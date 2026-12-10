import { useState, useEffect, useMemo, useRef } from 'react'
import { createClient } from '@supabase/supabase-js'
import { DEFAULT_ADDONS, DEFAULT_CATEGORIES, DEFAULT_STAFF, DEFAULT_SETTINGS, ROSTER, hoursFor, offeredAt, isRostered, worksAt, isClosed, applyCatalogue } from './catalogue.js'
import { melOffset } from './time.js'
import { CONSULT_FORMS } from './consultForms.js'
import { isEmail, isPhone } from './validate.js'

// ── Supabase ──────────────────────────────────────────────────────────────────
const supabase = import.meta.env.VITE_SUPABASE_URL
  ? createClient(import.meta.env.VITE_SUPABASE_URL, import.meta.env.VITE_SUPABASE_ANON_KEY)
  : null

// If a client pays but their browser closes before the booking is saved,
// we remember the payment here and finish saving it next time the page loads.
const PENDING_PAYMENT_KEY = 'vihara-pending-payment'

// ── Local storage persistence ─────────────────────────────────────────────────
const STORAGE_KEY = 'spa-data-v3'
function loadData(key, fallback) {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw)
      if (parsed[key] !== undefined) return parsed[key]
    }
  } catch {}
  return fallback
}
function saveData(key, value) {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}')
    raw[key] = value
    localStorage.setItem(STORAGE_KEY, JSON.stringify(raw))
  } catch {}
}

// ── Locations ─────────────────────────────────────────────────────────────────
const LOCATIONS = [
  {
    id: '00000000-0000-0000-0000-000000000001',
    key: 'parkdale',
    name: 'Parkdale',
    address: '1 Chandler Street, Parkdale VIC 3195',
    detail: 'Parkdale',
  },
  {
    id: '00000000-0000-0000-0000-000000000002',
    key: 'dromana',
    name: 'Dromana',
    address: '183 Point Nepean Rd, Dromana VIC 3936',
    detail: 'Inside HUM Yoga & Pilates, Dromana',
  },
]

// ── Helpers ───────────────────────────────────────────────────────────────────
const fmt = (mins) => {
  if (!mins) return '0 mins'
  const h = Math.floor(mins / 60)
  const m = mins % 60
  return [h && `${h} hr`, m && `${m} mins`].filter(Boolean).join(' ')
}

const fmtTime = (h, m = 0) => {
  const suffix = h >= 12 ? 'pm' : 'am'
  const hour = h > 12 ? h - 12 : h === 0 ? 12 : h
  return `${hour}:${m.toString().padStart(2, '0')}${suffix}`
}

const fmtDate = (date) =>
  date.toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long' })

// Shows $148.50 rather than $148.5, and $150 rather than $150.00
const money = (n) => Number.isInteger(Number(n)) ? String(n) : Number(n).toFixed(2)

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December']

function getDaysInMonth(year, month) {
  return new Date(year, month + 1, 0).getDate()
}

// Times when enough of the candidate therapists are free.
// busyByStaff: { staffId: [{start, end}] } in minutes past midnight.
// Each slot lists the free therapists, preferred one first.
function generateStaffSlots({ open, close, interval, duration, buffer = 0, busyByStaff, candidates, preferred, need, earliest = 0 }) {
  const slots = []
  // Each treatment is followed by `buffer` minutes of reset time, which can't be booked
  for (let cur = open * 60; cur + duration + buffer <= close * 60; cur += interval) {
    if (cur < earliest) continue
    const end = cur + duration + buffer
    let free = candidates.filter(id => !(busyByStaff[id] || []).some(b => cur < b.end + buffer && end > b.start))
    if (preferred) {
      if (!free.includes(preferred)) continue
      free = [preferred, ...free.filter(id => id !== preferred)]
    }
    if (free.length >= need) slots.push({ hour: Math.floor(cur / 60), minute: cur % 60, freeStaff: free })
  }
  return slots
}

function generateSlots(settings, totalDuration, existingBookings = []) {
  const { businessHoursStart: start, businessHoursEnd: end, slotInterval: interval } = settings
  const slots = []
  let cur = start * 60
  while (cur + totalDuration <= end * 60) {
    const slotEnd = cur + totalDuration
    const conflict = existingBookings.some(b => cur < b.end && slotEnd > b.start)
    if (!conflict) {
      slots.push({ hour: Math.floor(cur / 60), minute: cur % 60 })
    }
    cur += interval
  }
  return slots
}

// ── Main Component ────────────────────────────────────────────────────────────
export default function SpaBookingSystem() {
  const isAdmin = window.location.pathname.startsWith('/admin')
  const consultToken = window.location.pathname.startsWith('/consult/') ? window.location.pathname.replace('/consult/', '').replace(/\/$/, '').trim().toLowerCase() : null
  const payRef  = window.location.pathname.startsWith('/pay/') ? window.location.pathname.replace('/pay/', '').trim().toUpperCase() : null

  // Persisted data
  const [categories, setCategories] = useState(DEFAULT_CATEGORIES)
  const [allAddons, setAllAddons] = useState(DEFAULT_ADDONS)
  const [staff, setStaff] = useState(DEFAULT_STAFF)
  const [settings, setSettings] = useState(() => isAdmin ? loadData('settings', DEFAULT_SETTINGS) : DEFAULT_SETTINGS)
  // Menu as edited in Admin → Setup
  useEffect(() => {
    if (!supabase) return
    supabase.from('catalogue_overrides').select('data').eq('id', 'main').maybeSingle().then(({ data }) => {
      if (!data?.data) return
      applyCatalogue(data.data)
      setCategories(JSON.parse(JSON.stringify(DEFAULT_CATEGORIES)))
      setAllAddons(JSON.parse(JSON.stringify(DEFAULT_ADDONS)))
      setStaff(JSON.parse(JSON.stringify(DEFAULT_STAFF)))
    })
  }, [])

  // Location selection (pre-booking)
  const [selectedLocation, setSelectedLocation] = useState(null) // null | LOCATIONS[n]

  // Booking state
  const [step, setStep] = useState(0)
  const [bookingFor, setBookingFor] = useState(null) // null | 'solo' | 'couple'
  const [expandedCats, setExpandedCats] = useState(new Set(['cat1']))
  const [selectedServices, setSelectedServices] = useState([])
  const [selectedAddons, setSelectedAddons] = useState([])
  const [selectedStaff, setSelectedStaff] = useState(null)
  const [calMonth, setCalMonth] = useState(() => {
    const d = new Date()
    return { year: d.getFullYear(), month: d.getMonth() }
  })
  const [selectedDate, setSelectedDate] = useState(null)
  const [selectedTime, setSelectedTime] = useState(null)
  const [timeSlots, setTimeSlots] = useState([])
  const [customer, setCustomer] = useState({ firstName: '', lastName: '', email: '', mobile: '', notes: '' })
  const [customer2, setCustomer2] = useState({ firstName: '', lastName: '', email: '', mobile: '' })
  const [agreedToPolicy, setAgreedToPolicy] = useState(false)
  const [payChoice, setPayChoice] = useState('deposit') // 'deposit' | 'full'
  const [appliedGiftCard, setAppliedGiftCard] = useState(null)
  const [giftCardDiscount, setGiftCardDiscount] = useState(0)
  const [loading, setLoading] = useState(false)
  const [bookingRef, setBookingRef] = useState(null)

  // Admin tab + auth
  const [adminTab, setAdminTab] = useState('dashboard')
  const [adminAuthed, setAdminAuthed] = useState(false)
  const [adminChecking, setAdminChecking] = useState(isAdmin)

  // Admin: stay logged in on this device until "Log out"
  useEffect(() => {
    if (!isAdmin || !supabase) { setAdminChecking(false); return }
    supabase.auth.getSession().then(({ data }) => {
      setAdminAuthed(!!data.session)
      setAdminChecking(false)
    })
    const { data: sub } = supabase.auth.onAuthStateChange((_e, session) => setAdminAuthed(!!session))
    return () => sub.subscription.unsubscribe()
  }, [])

  // Persist changes
  useEffect(() => { if (isAdmin) saveData('categories', categories) }, [categories])
  useEffect(() => { if (isAdmin) saveData('addons', allAddons) }, [allAddons])
  useEffect(() => { if (isAdmin) saveData('staff', staff) }, [staff])
  useEffect(() => { if (isAdmin) saveData('settings', settings) }, [settings])

  // Finish saving any booking whose payment went through but wasn't saved
  useEffect(() => {
    if (isAdmin) return
    let pending = null
    try { pending = localStorage.getItem(PENDING_PAYMENT_KEY) } catch {}
    if (!pending) return
    fetch('/api/confirm-booking', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paymentIntentId: pending }),
    }).then(r => {
      // Saved, or the payment never went through — either way, stop retrying
      if (r.ok || r.status === 400 || r.status === 402) {
        try { localStorage.removeItem(PENDING_PAYMENT_KEY) } catch {}
      }
    }).catch(() => {})
  }, [])

  // Derived values
  const allServices = useMemo(() => categories.flatMap(c => c.services), [categories])

  const chosenServices = useMemo(
    () => selectedServices.map(id => allServices.find(s => s.id === id)).filter(Boolean),
    [selectedServices, allServices]
  )

  const chosenAddons = useMemo(
    () => selectedAddons.map(id => allAddons.find(a => a.id === id)).filter(Boolean),
    [selectedAddons, allAddons]
  )

  const isCouples = bookingFor === 'couple'

  const visibleCategories = useMemo(() => {
    let cats = categories
    if (bookingFor === 'couple') cats = cats.filter(c => c.couples)
    if (bookingFor === 'solo') cats = cats.filter(c => !c.couples)
    // Only show treatments offered at the chosen location; hide empty categories
    const locId = selectedLocation?.id
    return cats
      .map(c => ({ ...c, services: c.services.filter(s => offeredAt(s, locId) && !s.hidden) }))
      .filter(c => c.services.length > 0)
  }, [categories, bookingFor, selectedLocation])

  const totalDuration = useMemo(
    () => chosenServices.reduce((acc, s) => acc + s.duration, 0) +
          chosenAddons.reduce((acc, a) => acc + a.duration, 0),
    [chosenServices, chosenAddons]
  )

  const totalPrice = useMemo(
    () => chosenServices.reduce((acc, s) => acc + s.price, 0) +
          chosenAddons.reduce((acc, a) => acc + a.price, 0),
    [chosenServices, chosenAddons]
  )

  const depositAmount = useMemo(() => {
    const effectiveTotal = Math.max(0, totalPrice - giftCardDiscount)
    if (payChoice === 'full') return effectiveTotal
    const pct = isCouples ? settings.couplesDepositPercent : settings.depositPercent
    return Math.round(effectiveTotal * pct) / 100
  }, [totalPrice, isCouples, settings, payChoice, giftCardDiscount])

  // Eligible staff = staff who can perform ALL selected services
  const eligibleStaff = useMemo(() => {
    const here = staff.filter(s => worksAt(s.id, selectedLocation?.id))
    if (chosenServices.length === 0) return here
    const eligible = new Set(chosenServices[0].staff || [])
    chosenServices.slice(1).forEach(s => {
      const sSet = new Set(s.staff || [])
      for (const id of [...eligible]) { if (!sSet.has(id)) eligible.delete(id) }
    })
    return here.filter(s => eligible.has(s.id))
  }, [chosenServices, staff, selectedLocation])

  // Add-ons relevant to selected services (union)
  const relevantAddons = useMemo(() => {
    if (chosenServices.length === 0) return []
    const ids = new Set(chosenServices.flatMap(s => s.addons || []))
    return allAddons.filter(a => ids.has(a.id) && !a.hidden)
  }, [chosenServices, allAddons])

  // Load time slots when date or staff changes
  useEffect(() => {
    if (!selectedDate) { setTimeSlots([]); return }
    const hours = hoursFor(selectedLocation?.id, selectedDate.getDay())
    if (!hours) { setTimeSlots([]); return }
    let cancelled = false
    setLoading(true)
    const fetchSlots = async () => {
      const dayStr = selectedDate.toLocaleDateString('en-CA')
      let candidates = eligibleStaff.map(s => s.id).filter(id => isRostered(id, selectedLocation?.id, dayStr))
      let busyByStaff = {}
      if (candidates.length) {
        try {
          const res = await fetch('/api/availability', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ date: dayStr, staffIds: candidates }),
          })
          const data = await res.json()
          if (!res.ok) throw new Error(data.error)
          busyByStaff = data.busy || {}
          const offIds = new Set(data.off || [])
          candidates = candidates.filter(id => !offIds.has(id))
        } catch (e) {
          // Can't check availability — show no times rather than risk a double booking
          console.error('Availability error:', e)
          candidates = []
        }
      }
      // Don't offer times that have already passed (allow 30 minutes' notice)
      const now = new Date()
      const isToday = selectedDate.toDateString() === now.toDateString()
      const earliest = isToday ? now.getHours() * 60 + now.getMinutes() + 30 : 0
      if (!cancelled) {
        setTimeSlots(generateStaffSlots({
          open: hours[0], close: hours[1], interval: settings.slotInterval,
          duration: totalDuration, buffer: settings.bufferMins || 0, busyByStaff, candidates,
          preferred: selectedStaff && selectedStaff !== 'no-preference' ? selectedStaff : null,
          need: isCouples ? 2 : 1, earliest,
        }))
        setLoading(false)
      }
    }
    fetchSlots()
    return () => { cancelled = true }
  }, [selectedDate, selectedStaff, totalDuration, settings, selectedLocation, eligibleStaff, isCouples])

  const groupedSlots = useMemo(() => ({
    morning: timeSlots.filter(s => s.hour < 12),
    afternoon: timeSlots.filter(s => s.hour >= 12),
  }), [timeSlots])

  // Actions
  const toggleService = (id) => {
    setSelectedServices(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id])
    setSelectedAddons([])
    setSelectedStaff(null)
    setSelectedDate(null)
    setSelectedTime(null)
  }

  const toggleCat = (id) => {
    setExpandedCats(prev => {
      const next = new Set(prev)
      next.has(id) ? next.delete(id) : next.add(id)
      return next
    })
  }

  const goFromStep1 = () => {
    if (!selectedServices.length) return
    // Couples skip add-ons
    setStep(relevantAddons.length > 0 && !isCouples ? 2 : 3)
  }

  const goBackFromStep3 = () => setStep(relevantAddons.length > 0 && !isCouples ? 2 : 1)

  // The booking details sent to the server. The server works out the price itself.
  const buildBookingPayload = () => {
    const dateStr = selectedDate.toLocaleDateString('en-CA')
    const startISO = new Date(`${dateStr}T${String(selectedTime.hour).padStart(2,'0')}:${String(selectedTime.minute).padStart(2,'0')}:00${melOffset(dateStr)}`).toISOString()
    const free = selectedTime.freeStaff || []
    const staff1Id = free[0] ?? null
    const staff2Id = isCouples ? (free[1] ?? null) : null
    return {
      locationId: selectedLocation?.id ?? '00000000-0000-0000-0000-000000000001',
      serviceIds: selectedServices,
      addonIds: isCouples ? [] : selectedAddons,
      isCouples,
      payChoice,
      giftCardCode: appliedGiftCard?.code || '',
      startISO,
      staff1Id,
      staff2Id,
      customer,
      customer2: isCouples ? customer2 : {},
    }
  }

  // Called once the server has saved the booking
  const [emailSent, setEmailSent] = useState(false)
  const finishBooking = (ref, sent = false) => {
    setBookingRef(ref)
    setEmailSent(!!sent)
    setStep(7)
  }

  const resetBooking = () => {
    setSelectedLocation(null)
    setStep(0)
    setBookingFor(null)
    setSelectedServices([])
    setSelectedAddons([])
    setSelectedStaff(null)
    setSelectedDate(null)
    setSelectedTime(null)
    setCustomer({ firstName: '', lastName: '', email: '', mobile: '', notes: '' })
    setCustomer2({ firstName: '', lastName: '', email: '', mobile: '' })
    setAgreedToPolicy(false)
    setPayChoice('deposit')
    setAppliedGiftCard(null)
    setGiftCardDiscount(0)
    setBookingRef(null)
  }

  if (consultToken) return <ConsultPage token={consultToken} />
  if (payRef) {
    return <PaymentPage payRef={payRef} />
  }

  if (isAdmin) {
    if (adminChecking) return null
    if (!adminAuthed) {
      return <AdminLogin onSuccess={() => setAdminAuthed(true)} />
    }
    return (
      <AdminPanel
        categories={categories} setCategories={setCategories}
        allAddons={allAddons} setAllAddons={setAllAddons}
        staff={staff} setStaff={setStaff}
        settings={settings} setSettings={setSettings}
        adminTab={adminTab} setAdminTab={setAdminTab}
        onLogout={async () => { await supabase?.auth.signOut(); setAdminAuthed(false) }}
      />
    )
  }

  // ── Booking UI ──────────────────────────────────────────────────────────────
  return (
    <div style={S.page}>
      {/* Header */}
      <header style={S.header}>
        <h1 style={S.logo}>{settings.businessName}</h1>
        <p style={S.logoSub}>
          {selectedLocation ? selectedLocation.detail : 'Japanese Head Spa & Blow Dry Lounge'}
        </p>
        {step > 0 && step < 7 && (
          <div style={S.progressBar}>
            {[1,2,3,4,5,6].filter(n => isCouples || n !== 5).map((n) => (
              <div key={n} style={{...S.progressDot, ...(step >= n ? S.progressActive : {})}} />
            ))}
          </div>
        )}
      </header>

      <main style={S.main}>
        {!selectedLocation && (
          <StepLocation onSelect={setSelectedLocation} />
        )}
        {selectedLocation && step === 0 && (
          <StepWhoIsThis
            onSelect={(v) => { setBookingFor(v); setStep(v === 'group' ? 'group' : 1) }}
            onBack={() => setSelectedLocation(null)}
            selectedLocation={selectedLocation}
          />
        )}
        {selectedLocation && step === 'group' && (
          <GroupBookingFlow
            soloCategories={categories.filter(c => !c.couples)}
            staff={staff}
            settings={settings}
            onBack={() => { setBookingFor(null); setStep(0) }}
            onDone={resetBooking}
          />
        )}
        {step === 1 && (
          <StepServices
            categories={visibleCategories}
            selectedServices={selectedServices}
            toggleService={toggleService}
            expandedCats={expandedCats}
            toggleCat={toggleCat}
            onContinue={goFromStep1}
            onBack={() => { setBookingFor(null); setSelectedServices([]); setStep(0) }}
          />
        )}
        {step === 2 && (
          <StepAddons
            relevantAddons={relevantAddons}
            selectedAddons={selectedAddons}
            setSelectedAddons={setSelectedAddons}
            onSkip={() => setStep(3)}
            onBack={() => setStep(1)}
          />
        )}
        {step === 3 && (
          <StepStaffTime
            eligibleStaff={eligibleStaff}
            selectedStaff={selectedStaff}
            isCouples={isCouples}
            locationId={selectedLocation?.id}
            setSelectedStaff={(v) => { setSelectedStaff(v); setSelectedDate(null); setSelectedTime(null) }}
            calMonth={calMonth}
            setCalMonth={setCalMonth}
            selectedDate={selectedDate}
            setSelectedDate={(d) => { setSelectedDate(d); setSelectedTime(null) }}
            selectedTime={selectedTime}
            setSelectedTime={setSelectedTime}
            groupedSlots={groupedSlots}
            loading={loading}
            onContinue={() => { if (selectedDate && selectedTime) setStep(4) }}
            onBack={goBackFromStep3}
          />
        )}
        {step === 4 && (
          <StepDetails
            title={isCouples ? 'Your details' : 'Your details'}
            customer={customer}
            setCustomer={setCustomer}
            agreedToPolicy={agreedToPolicy}
            setAgreedToPolicy={setAgreedToPolicy}
            cancellationPolicy={settings.cancellationPolicy}
            onContinue={() => {
              const ok = customer.firstName && customer.lastName && isEmail(customer.email) && isPhone(customer.mobile) && agreedToPolicy
              if (ok) setStep(isCouples ? 5 : 6)
            }}
            onBack={() => setStep(3)}
          />
        )}
        {step === 5 && isCouples && (
          <StepPartnerDetails
            customer2={customer2}
            setCustomer2={setCustomer2}
            onContinue={() => {
              const blank = !customer2.firstName && !customer2.lastName && !customer2.email && !customer2.mobile
              const ok = blank || (customer2.firstName && (!customer2.email || isEmail(customer2.email)) && (!customer2.mobile || isPhone(customer2.mobile)))
              if (ok) setStep(6)
            }}
            onSkip={() => setStep(6)}
            onBack={() => setStep(4)}
          />
        )}
        {step === 6 && (
          <StepPayment
            chosenServices={chosenServices}
            chosenAddons={chosenAddons}
            selectedStaff={selectedStaff}
            staff={staff}
            selectedDate={selectedDate}
            selectedTime={selectedTime}
            totalDuration={totalDuration}
            totalPrice={totalPrice}
            depositAmount={depositAmount}
            isCouples={isCouples}
            settings={settings}
            customer={customer}
            customer2={customer2}
            payChoice={payChoice}
            setPayChoice={setPayChoice}
            appliedGiftCard={appliedGiftCard}
            setAppliedGiftCard={setAppliedGiftCard}
            giftCardDiscount={giftCardDiscount}
            setGiftCardDiscount={setGiftCardDiscount}
            loading={loading}
            getPayload={buildBookingPayload}
            onBooked={finishBooking}
            onBack={() => setStep(isCouples ? 5 : 4)}
          />
        )}
        {step === 7 && (
          <StepConfirmation
            bookingRef={bookingRef}
            chosenServices={chosenServices}
            chosenAddons={chosenAddons}
            selectedDate={selectedDate}
            selectedTime={selectedTime}
            customer={customer}
            customer2={isCouples ? customer2 : null}
            totalDuration={totalDuration}
            totalPrice={totalPrice}
            depositAmount={depositAmount}
            isCouples={isCouples}
            settings={settings}
            selectedLocation={selectedLocation}
            emailSent={emailSent}
            giftCardDiscount={giftCardDiscount}
            onNewBooking={resetBooking}
          />
        )}
      </main>

      {/* Floating booking summary */}
      {selectedLocation && step > 1 && step < 7 && chosenServices.length > 0 && (
        <div style={S.floatingSummary}>
          <div style={S.floatServices}>
            {chosenServices.map(s => s.name).join(' + ')}
            {chosenAddons.length > 0 && ` + ${chosenAddons.map(a => a.name).join(', ')}`}
          </div>
          <div style={S.floatPrice}>${totalPrice} · {fmt(totalDuration)}</div>
        </div>
      )}
    </div>
  )
}

// ── Step 0: Who Is This For ───────────────────────────────────────────────────
function StepWhoIsThis({ onSelect, onBack, selectedLocation }) {
  const isDromana = selectedLocation?.key === 'dromana'
  return (
    <div style={{...S.stepWrap, textAlign: 'center'}}>
      <h2 style={S.stepTitle}>Who is joining us?</h2>
      <p style={S.stepSub}>Let us know so we can tailor your booking</p>
      <div style={{ display: 'flex', gap: 16, justifyContent: 'center', marginTop: 32, flexWrap: 'wrap' }}>
        <button style={S.whoCard} onClick={() => onSelect('solo')}>
          <div style={S.whoIcon}>✦</div>
          <div style={S.whoTitle}>Just me</div>
          <div style={S.whoSub}>A solo treatment for one guest</div>
        </button>
        {!isDromana && (
          <button style={S.whoCard} onClick={() => onSelect('couple')}>
            <div style={S.whoIcon}>✦ ✦</div>
            <div style={S.whoTitle}>A couple</div>
            <div style={S.whoSub}>Two guests, side by side</div>
          </button>
        )}
        {/* Group bookings are taken by phone/email until online group payment is built */}
      </div>
      {isDromana ? (
        <p style={{...S.stepSub, marginTop: 20, fontStyle: 'italic'}}>Dromana is a single treatment room — solo bookings only.</p>
      ) : (
        <p style={{...S.stepSub, marginTop: 20, fontStyle: 'italic'}}>
          Booking for a group of three? Please call us on <a href="tel:+61392792895" style={{ color: 'inherit' }}>03 9279 2895</a> or
          email <a href="mailto:hello@viharaheadspa.com.au" style={{ color: 'inherit' }}>hello@viharaheadspa.com.au</a> and we'll arrange it for you.
        </p>
      )}
      <div style={{ marginTop: 32 }}>
        <button style={S.ghostBtn} onClick={onBack}>← Back</button>
      </div>
    </div>
  )
}

// ── Step –1: Location Selection ───────────────────────────────────────────────
function StepLocation({ onSelect }) {
  return (
    <div style={{...S.stepWrap, textAlign: 'center'}}>
      <h2 style={S.stepTitle}>Choose your location</h2>
      <p style={S.stepSub}>Select the Vihara location you'd like to visit</p>
      <div style={{ display: 'flex', gap: 20, justifyContent: 'center', marginTop: 36, flexWrap: 'wrap' }}>
        {LOCATIONS.map(loc => (
          <button key={loc.key} style={S.locationCard} onClick={() => onSelect(loc)}>
            <div style={S.locationIcon}>✦</div>
            <div style={S.locationName}>{loc.name}</div>
            <div style={S.locationAddress}>{loc.address}</div>
            {loc.key === 'dromana' && (
              <div style={S.locationTag}>Inside HUM Yoga & Pilates</div>
            )}
          </button>
        ))}
      </div>
    </div>
  )
}

// ── Step 1: Service Selection ─────────────────────────────────────────────────
function StepServices({ categories, selectedServices, toggleService, expandedCats, toggleCat, onContinue, onBack }) {
  const [openDesc, setOpenDesc] = useState(() => new Set())
  const toggleDesc = (e, id) => {
    e.preventDefault(); e.stopPropagation()
    setOpenDesc(prev => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n })
  }
  return (
    <div style={S.stepWrap}>
      <h2 style={S.stepTitle}>Select a service</h2>
      <p style={S.stepSub}>Choose one or more services for your visit</p>

      <div style={S.catList}>
        {categories.map(cat => (
          <div key={cat.id} style={S.catBlock}>
            <button style={S.catHeader} onClick={() => toggleCat(cat.id)}>
              <span>{cat.name}</span>
              <span style={{...S.chevron, ...(expandedCats.has(cat.id) ? S.chevronOpen : {})}}>›</span>
            </button>
            {expandedCats.has(cat.id) && (
              <div>
                {cat.services.map(svc => {
                  const sel = selectedServices.includes(svc.id)
                  return (
                    <label key={svc.id} style={{...S.svcRow, ...(sel ? S.svcRowSel : {})}}>
                      <input
                        type="checkbox"
                        checked={sel}
                        onChange={() => toggleService(svc.id)}
                        style={S.checkbox}
                      />
                      <div style={S.svcInfo}>
                        <div style={S.svcName}>{svc.name}</div>
                        <div style={S.svcMeta}>{fmt(svc.duration)} · ${svc.price}</div>
                        {svc.couples && <div style={S.couplesBadge}>For two guests</div>}
                        {svc.description && (
                          <div style={{ marginTop: 8, fontSize: 14, lineHeight: 1.55, color: '#6B5444' }}>
                            <span style={openDesc.has(svc.id) ? {} : {
                              display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden',
                            }}>{svc.description}</span>
                            <button type="button" onClick={(e) => toggleDesc(e, svc.id)}
                              style={{ background: 'none', border: 'none', padding: 0, marginTop: 4, color: '#8A6A4A',
                                fontSize: 13, fontFamily: 'inherit', textDecoration: 'underline', cursor: 'pointer' }}>
                              {openDesc.has(svc.id) ? 'Show less' : 'Read more'}
                            </button>
                          </div>
                        )}
                      </div>
                    </label>
                  )
                })}
              </div>
            )}
          </div>
        ))}
      </div>

      <div style={{...S.btnRow, marginTop: 24}}>
        <button style={S.ghostBtn} onClick={onBack}>Back</button>
        {selectedServices.length > 0 && (
          <button style={S.primaryBtn} onClick={onContinue}>Continue</button>
        )}
      </div>
    </div>
  )
}

// ── Step 2: Add-ons ───────────────────────────────────────────────────────────
function StepAddons({ relevantAddons, selectedAddons, setSelectedAddons, onSkip, onBack }) {
  const toggle = (id) =>
    setSelectedAddons(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id])

  return (
    <div style={S.stepWrap}>
      <h2 style={S.stepTitle}>Clients also like…</h2>
      <p style={S.stepSub}>Would you like to add anything to your experience?</p>

      <div style={S.addonList}>
        {relevantAddons.map(addon => {
          const sel = selectedAddons.includes(addon.id)
          return (
            <label key={addon.id} style={{...S.addonRow, ...(sel ? S.addonRowSel : {})}}>
              <input
                type="checkbox"
                checked={sel}
                onChange={() => toggle(addon.id)}
                style={S.checkbox}
              />
              <div style={S.addonInfo}>
                <div style={S.addonName}>{addon.name}</div>
                <div style={S.addonMeta}>
                  {addon.duration > 0 ? `+${fmt(addon.duration)} · ` : ''}${addon.price}
                </div>
              </div>
            </label>
          )
        })}
      </div>

      <div style={S.btnRow}>
        <button style={S.ghostBtn} onClick={onBack}>Back</button>
        <button style={S.primaryBtn} onClick={onSkip}>
          {selectedAddons.length > 0 ? 'Continue' : 'Skip'}
        </button>
      </div>
    </div>
  )
}

// ── Step 3: Staff + Date/Time ─────────────────────────────────────────────────
function StepStaffTime({
  eligibleStaff, selectedStaff, setSelectedStaff, isCouples, locationId,
  calMonth, setCalMonth,
  selectedDate, setSelectedDate,
  selectedTime, setSelectedTime,
  groupedSlots, loading,
  onContinue, onBack,
}) {
  const today = new Date(); today.setHours(0,0,0,0)
  const { year, month } = calMonth
  const firstDay = new Date(year, month, 1).getDay()
  const daysInMonth = getDaysInMonth(year, month)

  const prevMonth = () => setCalMonth(prev => {
    const d = new Date(prev.year, prev.month - 1, 1)
    return { year: d.getFullYear(), month: d.getMonth() }
  })
  const nextMonth = () => setCalMonth(prev => {
    const d = new Date(prev.year, prev.month + 1, 1)
    return { year: d.getFullYear(), month: d.getMonth() }
  })

  const isDateSelected = (day) =>
    selectedDate &&
    selectedDate.getDate() === day &&
    selectedDate.getMonth() === month &&
    selectedDate.getFullYear() === year

  const canContinue = selectedDate && selectedTime

  return (
    <div style={S.stepWrap}>
      <h2 style={S.stepTitle}>Choose your time</h2>
      {isCouples && (
        <p style={{...S.stepSub, marginBottom: 16}}>
          Two therapists will be assigned — one for each guest. Select a preferred therapist below, or choose first available.
        </p>
      )}

      {/* Staff selection */}
      <div style={S.staffGrid}>
        <button
          style={{...S.staffCard, ...(selectedStaff === 'no-preference' ? S.staffCardActive : {})}}
          onClick={() => setSelectedStaff('no-preference')}
        >
          <div style={S.staffInitial}>✦</div>
          <div style={S.staffName}>No preference</div>
          <div style={S.staffRole}>{isCouples ? 'First available pair' : 'First available'}</div>
        </button>
        {eligibleStaff.map(s => (
          <button
            key={s.id}
            style={{...S.staffCard, ...(selectedStaff === s.id ? S.staffCardActive : {})}}
            onClick={() => setSelectedStaff(s.id)}
          >
            <div style={S.staffInitial}>{s.name[0]}</div>
            <div style={S.staffName}>{s.name}</div>
            <div style={S.staffRole}>{s.role}</div>
          </button>
        ))}
      </div>

      {selectedStaff && (
        <>
          {/* Calendar */}
          <div style={S.calendar}>
            <div style={S.calHeader}>
              <button style={S.calNav} onClick={prevMonth}>‹</button>
              <span style={S.calMonthLabel}>{MONTHS[month]} {year}</span>
              <button style={S.calNav} onClick={nextMonth}>›</button>
            </div>
            <div style={S.calGrid}>
              {DAYS.map(d => <div key={d} style={S.calDayLbl}>{d}</div>)}
              {Array.from({ length: firstDay }).map((_, i) => <div key={`e${i}`} />)}
              {Array.from({ length: daysInMonth }).map((_, i) => {
                const day = i + 1
                const date = new Date(year, month, day)
                const dStr = date.toLocaleDateString('en-CA')
                const pool = (selectedStaff && selectedStaff !== 'no-preference')
                  ? [selectedStaff] : eligibleStaff.map(s => s.id)
                const working = pool.filter(id => isRostered(id, locationId, dStr)).length
                const past = date < today || !hoursFor(locationId, date.getDay()) ||
                  (isCouples ? (working < 1 || eligibleStaff.filter(s => isRostered(s.id, locationId, dStr)).length < 2) : working < 1)
                return (
                  <button
                    key={day}
                    disabled={past}
                    onClick={() => !past && setSelectedDate(date)}
                    style={{
                      ...S.calDay,
                      ...(past ? S.calDayPast : {}),
                      ...(isDateSelected(day) ? S.calDaySelected : {}),
                    }}
                  >
                    {day}
                  </button>
                )
              })}
            </div>
          </div>

          {/* Time slots */}
          {selectedDate && (
            <div style={S.timeSection}>
              <h3 style={S.timeSectionTitle}>{fmtDate(selectedDate)}</h3>
              {loading ? (
                <p style={S.loadingText}>Finding available times…</p>
              ) : (
                <>
                  {groupedSlots.morning.length > 0 && (
                    <div style={{ marginBottom: 20 }}>
                      <div style={S.timeGroupLabel}>Morning</div>
                      <div style={S.timeGrid}>
                        {groupedSlots.morning.map(slot => {
                          const sel = selectedTime?.hour === slot.hour && selectedTime?.minute === slot.minute
                          return (
                            <button
                              key={`${slot.hour}:${slot.minute}`}
                              style={{...S.timeSlot, ...(sel ? S.timeSlotSel : {})}}
                              onClick={() => setSelectedTime(slot)}
                            >
                              {fmtTime(slot.hour, slot.minute)}
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  )}
                  {groupedSlots.afternoon.length > 0 && (
                    <div>
                      <div style={S.timeGroupLabel}>Afternoon</div>
                      <div style={S.timeGrid}>
                        {groupedSlots.afternoon.map(slot => {
                          const sel = selectedTime?.hour === slot.hour && selectedTime?.minute === slot.minute
                          return (
                            <button
                              key={`${slot.hour}:${slot.minute}`}
                              style={{...S.timeSlot, ...(sel ? S.timeSlotSel : {})}}
                              onClick={() => setSelectedTime(slot)}
                            >
                              {fmtTime(slot.hour, slot.minute)}
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  )}
                  {!loading && groupedSlots.morning.length === 0 && groupedSlots.afternoon.length === 0 && (
                    <p style={S.noSlots}>No availability on this day — please try another date.</p>
                  )}
                </>
              )}
            </div>
          )}
        </>
      )}

      <div style={S.btnRow}>
        <button style={S.ghostBtn} onClick={onBack}>Back</button>
        <button
          style={{...S.primaryBtn, ...(!canContinue ? S.btnDisabled : {})}}
          onClick={onContinue}
          disabled={!canContinue}
        >
          Continue
        </button>
      </div>
    </div>
  )
}

// ── Step 4: Customer Details ───────────────────────────────────────────────────
function StepDetails({ customer, setCustomer, agreedToPolicy, setAgreedToPolicy, cancellationPolicy, onContinue, onBack }) {
  const update = (field) => (e) => setCustomer(p => ({...p, [field]: e.target.value}))
  const [touched, setTouched] = useState({})
  const emailOk = isEmail(customer.email)
  const mobileOk = isPhone(customer.mobile)
  const canContinue = customer.firstName && customer.lastName && emailOk && mobileOk && agreedToPolicy
  const hint = { color: '#A0522D', fontSize: 13, marginTop: 6 }

  return (
    <div style={S.stepWrap}>
      <h2 style={S.stepTitle}>Your details</h2>

      <div style={S.formRow}>
        <div style={S.formField}>
          <label style={S.fieldLabel}>First name *</label>
          <input style={S.input} value={customer.firstName} onChange={update('firstName')} placeholder="First name" />
        </div>
        <div style={S.formField}>
          <label style={S.fieldLabel}>Last name *</label>
          <input style={S.input} value={customer.lastName} onChange={update('lastName')} placeholder="Last name" />
        </div>
      </div>

      <div style={S.formField}>
        <label style={S.fieldLabel}>Email *</label>
        <input style={S.input} type="email" value={customer.email} onChange={update('email')} placeholder="your@email.com"
          onBlur={() => setTouched(t => ({ ...t, email: true }))} />
        {touched.email && customer.email && !emailOk && <div style={hint}>Please check your email address, e.g. name@gmail.com</div>}
      </div>

      <div style={S.formField}>
        <label style={S.fieldLabel}>Mobile *</label>
        <input style={S.input} type="tel" value={customer.mobile} onChange={update('mobile')} placeholder="04XX XXX XXX"
          onBlur={() => setTouched(t => ({ ...t, mobile: true }))} />
        {touched.mobile && customer.mobile && !mobileOk && <div style={hint}>Please check your mobile number, e.g. 0412 345 678</div>}
      </div>

      <div style={S.formField}>
        <label style={S.fieldLabel}>Notes (optional)</label>
        <textarea style={{...S.input, ...S.textarea}} value={customer.notes} onChange={update('notes')} placeholder="Anything we should know for your visit…" rows={3} />
      </div>

      {/* Cancellation policy */}
      <div style={S.policyBox}>
        <h3 style={S.policyTitle}>Cancellation Policy</h3>
        <p style={S.policyText}>{cancellationPolicy}</p>
        <label style={S.policyAgree}>
          <input
            type="checkbox"
            checked={agreedToPolicy}
            onChange={e => setAgreedToPolicy(e.target.checked)}
            style={{ marginRight: 10, accentColor: GOLD, width: 16, height: 16 }}
          />
          I have read and agree to the cancellation policy
        </label>
      </div>

      <div style={S.btnRow}>
        <button style={S.ghostBtn} onClick={onBack}>Back</button>
        <button
          style={{...S.primaryBtn, ...(!canContinue ? S.btnDisabled : {})}}
          onClick={onContinue}
          disabled={!canContinue}
        >
          Continue
        </button>
      </div>
    </div>
  )
}

// ── Step 5: Partner Details (couples only) ────────────────────────────────────
function StepPartnerDetails({ customer2, setCustomer2, onContinue, onSkip, onBack }) {
  const update = (field) => (e) => setCustomer2(p => ({...p, [field]: e.target.value}))
  const canContinue = customer2.firstName && (!customer2.email || isEmail(customer2.email)) && (!customer2.mobile || isPhone(customer2.mobile))
  const skip = () => { setCustomer2({ firstName: '', lastName: '', email: '', mobile: '' }); onSkip() }

  return (
    <div style={S.stepWrap}>
      <h2 style={S.stepTitle}>Your guest's details</h2>
      <p style={S.stepSub}>Please enter the details of the person joining you — or, if you'd rather, we can take them when you arrive</p>

      <div style={S.formRow}>
        <div style={S.formField}>
          <label style={S.fieldLabel}>First name *</label>
          <input style={S.input} value={customer2.firstName} onChange={update('firstName')} placeholder="First name" />
        </div>
        <div style={S.formField}>
          <label style={S.fieldLabel}>Last name</label>
          <input style={S.input} value={customer2.lastName} onChange={update('lastName')} placeholder="Last name" />
        </div>
      </div>
      <div style={S.formField}>
        <label style={S.fieldLabel}>Email <span style={{fontWeight:400,color:'#8B6F5E'}}>(optional)</span></label>
        <input style={S.input} type="email" value={customer2.email} onChange={update('email')} placeholder="their@email.com" />
      </div>
      <div style={S.formField}>
        <label style={S.fieldLabel}>Mobile <span style={{fontWeight:400,color:'#8B6F5E'}}>(optional)</span></label>
        <input style={S.input} type="tel" value={customer2.mobile} onChange={update('mobile')} placeholder="04XX XXX XXX" />
      </div>

      <div style={S.btnRow}>
        <button style={S.ghostBtn} onClick={onBack}>Back</button>
        <button
          style={{...S.primaryBtn, ...(!canContinue ? S.btnDisabled : {})}}
          onClick={onContinue}
          disabled={!canContinue}
        >
          Continue
        </button>
      </div>
      <div style={{ textAlign: 'center', marginTop: 14 }}>
        <button onClick={skip} style={{ background: 'none', border: 'none', color: '#8B6F5E', textDecoration: 'underline', cursor: 'pointer', fontSize: 14, fontFamily: 'inherit' }}>
          Skip — we'll give their details on arrival
        </button>
      </div>
    </div>
  )
}

// ── Step 6: Payment ───────────────────────────────────────────────────────────
function StepPayment({
  chosenServices, chosenAddons, selectedStaff, staff,
  selectedDate, selectedTime, totalDuration, totalPrice,
  depositAmount, isCouples, settings, customer, customer2,
  payChoice, setPayChoice,
  appliedGiftCard, setAppliedGiftCard, giftCardDiscount, setGiftCardDiscount,
  loading, getPayload, onBooked, onBack,
}) {
  const staffMember = staff.find(s => s.id === selectedStaff)
  const endMin = selectedTime.hour * 60 + selectedTime.minute + totalDuration
  const effectiveTotal = Math.max(0, totalPrice - giftCardDiscount)
  const minDeposit = Math.round(effectiveTotal * (isCouples ? settings.couplesDepositPercent : settings.depositPercent)) / 100
  const [gcInput, setGcInput] = useState('')
  const [gcError, setGcError] = useState('')
  const [gcLoading, setGcLoading] = useState(false)

  async function applyGiftCard() {
    const code = gcInput.trim().toUpperCase()
    if (!code) return
    setGcLoading(true)
    setGcError('')
    try {
      const res = await fetch('/api/gift-card', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      })
      const data = await res.json()
      if (!res.ok) { setGcError(data.error || 'Code not found.'); setGcLoading(false); return }
      const discount = Math.min(data.remaining, totalPrice)
      setAppliedGiftCard({ code: data.code, remaining: data.remaining })
      setGiftCardDiscount(discount)
      setGcInput('')
      setGcError('')
    } catch(e) { setGcError('Could not validate code. Please try again.') }
    setGcLoading(false)
  }

  function removeGiftCard() {
    setAppliedGiftCard(null)
    setGiftCardDiscount(0)
    setGcError('')
  }

  // ── Stripe ────────────────────────────────────────────────────────────────
  const PUBLISHABLE_KEY = import.meta.env.VITE_STRIPE_PUBLISHABLE_KEY
  const stripeRef = useRef(null)
  const cardMountRef = useRef(null)
  const cardElementRef = useRef(null)
  const [payLoading, setPayLoading] = useState(false)
  const [cardError, setCardError] = useState('')
  const [stripeLoaded, setStripeLoaded] = useState(false)

  useEffect(() => {
    if (!PUBLISHABLE_KEY) return
    let mounted = true
    import('@stripe/stripe-js').then(({ loadStripe }) => {
      loadStripe(PUBLISHABLE_KEY).then(stripe => {
        if (!mounted || !stripe || !cardMountRef.current) return
        stripeRef.current = stripe
        const elements = stripe.elements()
        const card = elements.create('card', {
          hidePostalCode: true,
          style: {
            base: {
              fontFamily: 'Lato, sans-serif',
              fontSize: '16px',
              color: '#3C2A1E',
              '::placeholder': { color: '#B8A898' },
            }
          }
        })
        card.mount(cardMountRef.current)
        cardElementRef.current = card
        card.on('change', e => setCardError(e.error?.message || ''))
        setStripeLoaded(true)
      })
    })
    return () => {
      mounted = false
      if (cardElementRef.current) {
        try { cardElementRef.current.destroy() } catch(e) {}
      }
    }
  }, [PUBLISHABLE_KEY])

  async function postJSON(url, body) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    let data = {}
    try { data = await res.json() } catch {}
    if (!res.ok) throw new Error(data.error || 'Something went wrong. Please try again.')
    return data
  }

  // After a successful payment, ask the server to save the booking.
  // Tries a few times in case the connection drops.
  async function saveAfterPayment(paymentIntentId) {
    let lastErr
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        return await postJSON('/api/confirm-booking', { paymentIntentId })
      } catch (e) {
        lastErr = e
        await new Promise(r => setTimeout(r, 1500 * (attempt + 1)))
      }
    }
    throw lastErr
  }

  async function handleConfirm() {
    const amountToPay = depositAmount
    setCardError('')

    // Never confirm a paid booking without taking payment
    if (amountToPay > 0 && (!PUBLISHABLE_KEY || !stripeRef.current || !cardElementRef.current)) {
      setCardError('Online payment is not available right now. Please try again shortly, or contact us to book.')
      return
    }

    setPayLoading(true)
    const payload = getPayload()

    // Nothing to pay (e.g. a gift card covers it) — the server double-checks this
    if (amountToPay <= 0) {
      try {
        const { ref, emailSent } = await postJSON('/api/confirm-booking', { booking: payload })
        onBooked(ref, emailSent)
      } catch (e) {
        setCardError(e.message)
        setPayLoading(false)
      }
      return
    }

    // 1. Server works out the price and sets up the payment
    let intent
    try {
      intent = await postJSON('/api/create-payment-intent', { booking: payload })
    } catch (e) {
      setCardError(e.message)
      setPayLoading(false)
      return
    }
    if (Math.abs(Number(intent.amount) - amountToPay) > 0.009) {
      setCardError('Our prices have been updated since this page loaded. Please refresh the page and book again — you have not been charged.')
      setPayLoading(false)
      return
    }

    // 2. Take the card payment
    try { localStorage.setItem(PENDING_PAYMENT_KEY, intent.paymentIntentId) } catch {}
    const { error: stripeError } = await stripeRef.current.confirmCardPayment(intent.clientSecret, {
      payment_method: {
        card: cardElementRef.current,
        billing_details: {
          name: `${customer.firstName} ${customer.lastName}`,
          email: customer.email,
          phone: customer.mobile || undefined,
        }
      }
    })
    if (stripeError) {
      try { localStorage.removeItem(PENDING_PAYMENT_KEY) } catch {}
      setCardError(stripeError.message)
      setPayLoading(false)
      return
    }

    // 3. Payment went through — save the booking on the server
    try {
      const { ref, emailSent } = await saveAfterPayment(intent.paymentIntentId)
      try { localStorage.removeItem(PENDING_PAYMENT_KEY) } catch {}
      onBooked(ref, emailSent)
    } catch (e) {
      setCardError('Your payment was successful and your booking is being finalised. Please do not pay again — we will be in touch to confirm. If you have any questions, please contact us.')
      setPayLoading(false)
    }
  }

  return (
    <div style={S.stepWrap}>
      <h2 style={S.stepTitle}>Review & confirm</h2>

      {/* Booking summary card */}
      <div style={S.summaryCard}>
        <div style={S.summarySection}>
          <div style={S.summaryLabel}>Services</div>
          {chosenServices.map(s => (
            <div key={s.id} style={S.summaryRow}>
              <span>{s.name}</span><span>${s.price}</span>
            </div>
          ))}
          {chosenAddons.map(a => (
            <div key={a.id} style={S.summaryRow}>
              <span>{a.name}</span><span>${a.price}</span>
            </div>
          ))}
          <div style={{...S.summaryRow, ...S.summaryTotal}}>
            <span>Total</span><span>${totalPrice}</span>
          </div>
        </div>

        <div style={S.summarySection}>
          <div style={S.summaryLabel}>Appointment</div>
          <div style={S.summaryRow}><span>Date</span><span>{fmtDate(selectedDate)}</span></div>
          <div style={S.summaryRow}>
            <span>Time</span>
            <span>{fmtTime(selectedTime.hour, selectedTime.minute)} – {fmtTime(Math.floor(endMin/60), endMin%60)}</span>
          </div>
          <div style={S.summaryRow}><span>Duration</span><span>{fmt(totalDuration)}</span></div>
          <div style={S.summaryRow}><span>Specialist</span><span>{staffMember?.name || 'First available'}</span></div>
        </div>

        <div style={S.summarySection}>
          <div style={S.summaryLabel}>{isCouples ? 'Guest 1' : 'Guest'}</div>
          <div style={S.summaryRow}><span>Name</span><span>{customer.firstName} {customer.lastName}</span></div>
          <div style={S.summaryRow}><span>Email</span><span>{customer.email}</span></div>
          <div style={S.summaryRow}><span>Mobile</span><span>{customer.mobile}</span></div>
        </div>
        {isCouples && (
          <div style={S.summarySection}>
            <div style={S.summaryLabel}>Guest 2</div>
            {customer2.firstName ? (<>
              <div style={S.summaryRow}><span>Name</span><span>{customer2.firstName} {customer2.lastName}</span></div>
              {customer2.email && <div style={S.summaryRow}><span>Email</span><span>{customer2.email}</span></div>}
              {customer2.mobile && <div style={S.summaryRow}><span>Mobile</span><span>{customer2.mobile}</span></div>}
            </>) : (
              <div style={S.summaryRow}><span>Details</span><span>To be added on arrival</span></div>
            )}
          </div>
        )}
      </div>

      {/* Deposit/full pay choice */}
      <div style={S.depositBox}>
        <div style={S.depositTitle}>Payment required to confirm</div>
        <div style={S.payChoiceRow}>
          <label style={S.payChoice}>
            <input type="radio" name="pay" value="deposit" checked={payChoice === 'deposit'} onChange={() => setPayChoice('deposit')} style={{ marginRight: 8 }} />
            Pay 50% deposit — ${money(minDeposit)}
            {isCouples && <span style={{ display: 'block', fontSize: 12, color: '#8A7060', marginTop: 2 }}>Each guest pays the remaining 50% on the day</span>}
          </label>
          <label style={S.payChoice}>
            <input type="radio" name="pay" value="full" checked={payChoice === 'full'} onChange={() => setPayChoice('full')} style={{ marginRight: 8 }} />
            Pay in full — ${totalPrice}
          </label>
        </div>
        <div style={S.depositNote}>
          A 50% deposit is required to secure your booking. The remaining balance is payable on the day.
        </div>
      </div>

      {/* Gift card redemption */}
      <div style={S.depositBox}>
        <div style={S.depositTitle}>Have a gift card?</div>
        {appliedGiftCard ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 8 }}>
            <div style={{ flex: 1, background: '#f0ece6', borderRadius: 8, padding: '10px 14px', fontSize: 14, color: '#3C2A1E' }}>
              <strong>{appliedGiftCard.code}</strong> — ${giftCardDiscount} credit applied
              {giftCardDiscount < appliedGiftCard.remaining && (
                <span style={{ fontSize: 12, color: '#8A7060', display: 'block' }}>
                  ${appliedGiftCard.remaining - giftCardDiscount} remaining on card after this booking
                </span>
              )}
            </div>
            <button style={S.ghostBtn} onClick={removeGiftCard}>Remove</button>
          </div>
        ) : (
          <div style={{ display: 'flex', gap: 10, marginTop: 8 }}>
            <input
              style={{ flex: 1, padding: '10px 14px', border: '1.5px solid #D4C5B0', borderRadius: 8, fontSize: 14, fontFamily: 'inherit', background: '#FAF6F0', color: '#3C2A1E' }}
              placeholder="Enter gift card code"
              value={gcInput}
              onChange={e => setGcInput(e.target.value.toUpperCase())}
              onKeyDown={e => e.key === 'Enter' && applyGiftCard()}
            />
            <button style={S.primaryBtn} onClick={applyGiftCard} disabled={gcLoading || !gcInput.trim()}>
              {gcLoading ? '…' : 'Apply'}
            </button>
          </div>
        )}
        {gcError && <div style={{ color: '#b44', fontSize: 13, marginTop: 6 }}>{gcError}</div>}
        {giftCardDiscount > 0 && (
          <div style={{ marginTop: 10, fontSize: 14, color: '#3C2A1E' }}>
            Original total: <s>${totalPrice}</s> → <strong>${effectiveTotal} after gift card</strong>
          </div>
        )}
      </div>

      {/* Stripe card input */}
      {depositAmount > 0 && (
        <div style={S.stripeBox}>
          {PUBLISHABLE_KEY ? (
            <>
              <div style={S.stripeLabel}>Secure card payment</div>
              <div ref={cardMountRef} style={{ padding: '12px 4px', minHeight: 44 }} />
              {!stripeLoaded && (
                <div style={{ fontSize: 13, color: '#9A8878', textAlign: 'center', padding: '8px 0' }}>Loading payment form…</div>
              )}
              {cardError && (
                <div style={{ color: '#c0392b', fontSize: 13, marginTop: 8 }}>{cardError}</div>
              )}
              <div style={{ fontSize: 12, color: '#9A8878', marginTop: 10, display: 'flex', alignItems: 'center', gap: 6 }}>
                <span>🔒</span> Payments secured by Stripe
              </div>
            </>
          ) : (
            <p style={S.stripeNote}>
              Online payment is not available right now. Please try again shortly, or contact us to book.
            </p>
          )}
        </div>
      )}

      {cardError && depositAmount <= 0 && (
        <div style={{ color: '#c0392b', fontSize: 13, marginBottom: 12 }}>{cardError}</div>
      )}
      <div style={S.btnRow}>
        <button style={S.ghostBtn} onClick={onBack} disabled={loading || payLoading}>Back</button>
        <button
          style={S.primaryBtn}
          onClick={handleConfirm}
          disabled={loading || payLoading || (depositAmount > 0 && (!PUBLISHABLE_KEY || !stripeLoaded))}
        >
          {(loading || payLoading) ? 'Processing…' : depositAmount > 0 ? `Pay $${money(depositAmount)}` : 'Confirm booking'}
        </button>
      </div>
    </div>
  )
}

// ── Step 7: Confirmation ──────────────────────────────────────────────────────
function StepConfirmation({
  bookingRef, chosenServices, chosenAddons,
  selectedDate, selectedTime, customer, customer2,
  totalDuration, totalPrice, depositAmount,
  isCouples, settings, selectedLocation, onNewBooking, emailSent, giftCardDiscount,
}) {
  const endMin = selectedTime.hour * 60 + selectedTime.minute + totalDuration
  return (
    <div style={{...S.stepWrap, textAlign: 'center'}}>
      <div style={S.confirmIcon}>✓</div>
      <h2 style={S.stepTitle}>You're booked in!</h2>
      <p style={S.stepSub}>
        {emailSent
          ? `A confirmation has been sent to ${customer.email}`
          : 'Your booking is confirmed. Please keep your booking reference below.'}
      </p>

      <div style={S.confirmCard}>
        <div style={S.confirmRef}>Booking ref: {bookingRef}</div>
        <div style={S.confirmService}>{chosenServices.map(s => s.name).join(' + ')}</div>
        {chosenAddons.length > 0 && (
          <div style={S.confirmMeta}>{chosenAddons.map(a => a.name).join(' · ')}</div>
        )}
        <div style={S.confirmMeta}>{fmtDate(selectedDate)}</div>
        <div style={S.confirmMeta}>
          {fmtTime(selectedTime.hour, selectedTime.minute)} – {fmtTime(Math.floor(endMin/60), endMin%60)} ({fmt(totalDuration)})
        </div>
        <div style={{...S.confirmMeta, marginTop: 12, fontWeight: 600}}>
          {(() => {
            const paidNow = Number(depositAmount) + Number(giftCardDiscount || 0)
            const balance = Math.max(0, Math.round((Number(totalPrice) - paidNow) * 100) / 100)
            if (balance <= 0) return <>Paid in full: ${money(totalPrice)}</>
            return <>Deposit paid: ${money(paidNow)}<br />Balance due on the day: ${money(balance)}</>
          })()}
        </div>
      </div>

      <p style={S.confirmAddress}>
        {settings.businessName}<br />
        {selectedLocation ? selectedLocation.address : settings.businessAddress}
        {selectedLocation?.key === 'dromana' && <><br /><span style={{ fontStyle: 'italic' }}>Inside HUM Yoga & Pilates</span></>}
      </p>

      {/* Before you arrive */}
      <div style={{
        margin: '32px auto 0',
        maxWidth: 420,
        textAlign: 'left',
        background: '#F5F0EA',
        borderRadius: 12,
        padding: '24px 28px',
        border: '1px solid #E8DFCF',
      }}>
        <p style={{
          fontFamily: '"Cormorant Garamond", "Playfair Display", Georgia, serif',
          fontSize: 18,
          fontWeight: 600,
          color: '#3C2A1E',
          margin: '0 0 16px',
          letterSpacing: '0.02em',
        }}>Before you arrive</p>
        {[
          { icon: '◷', text: 'We recommend arriving 10 minutes early to settle in before your treatment begins.' },
          { icon: '✦', text: "Wear comfortable, loose clothing — you'll want to feel relaxed from the moment you walk in." },
          { icon: '☕', text: 'Please avoid caffeine for a few hours before your appointment for the deepest nervous system reset.' },
          { icon: '📋', text: "Don't forget to fill out your consultation form — it helps us personalise your ritual." },
        ].map(({ icon, text }, i) => (
          <div key={i} style={{ display: 'flex', gap: 14, marginBottom: i < 3 ? 14 : 0, alignItems: 'flex-start' }}>
            <span style={{ fontSize: 16, color: '#8B6F5E', marginTop: 2, flexShrink: 0 }}>{icon}</span>
            <p style={{ margin: 0, fontSize: 14, color: '#5C4033', lineHeight: 1.6 }}>{text}</p>
          </div>
        ))}
      </div>

      <button style={{ ...S.ghostBtn, marginTop: 28 }} onClick={onNewBooking}>Make another booking</button>
    </div>
  )
}

// ── Group Booking Flow (2–3 Guests) ──────────────────────────────────────────
function GroupBookingFlow({ soloCategories, staff, settings, onBack, onDone }) {
  const allSoloServices = soloCategories.flatMap(c => c.services)
  const [gStep, setGStep] = useState('size') // size → services → datetime → details → payment → confirmed
  const [groupSize, setGroupSize] = useState(2)
  const [guestServices, setGuestServices] = useState([null, null, null])
  const [expandedCats, setExpandedCats] = useState(new Set([soloCategories[0]?.id]))
  const [selectedDate, setSelectedDate] = useState(null)
  const [selectedTime, setSelectedTime] = useState(null)
  const [timeSlots, setTimeSlots] = useState([])
  const [loadingSlots, setLoadingSlots] = useState(false)
  const [calMonth, setCalMonth] = useState(() => { const d = new Date(); return { year: d.getFullYear(), month: d.getMonth() } })
  const [currentGuest, setCurrentGuest] = useState(0)
  const [guestDetails, setGuestDetails] = useState([
    { firstName: '', lastName: '', email: '', mobile: '' },
    { firstName: '', lastName: '', email: '', mobile: '' },
    { firstName: '', lastName: '', email: '', mobile: '' },
  ])
  const [loading, setLoading] = useState(false)
  const [bookingRef, setBookingRef] = useState(null)

  const guests = Array.from({ length: groupSize }, (_, i) => i)
  const longestDuration = Math.max(...guestServices.slice(0, groupSize).map(id => allSoloServices.find(s => s.id === id)?.duration || 0))
  const totalPrice = guestServices.slice(0, groupSize).reduce((acc, id) => acc + (allSoloServices.find(s => s.id === id)?.price || 0), 0)

  // Load time slots
  useEffect(() => {
    if (!selectedDate || longestDuration === 0) { setTimeSlots([]); return }
    let cancelled = false
    setLoadingSlots(true)
    const fetchSlots = async () => {
      let existing = []
      if (supabase) {
        const dateStr = selectedDate.toLocaleDateString('en-CA')
        const dayStart = new Date(`${dateStr}T00:00:00${melOffset(dateStr)}`).toISOString()
        const dayEnd = new Date(`${dateStr}T23:59:59${melOffset(dateStr)}`).toISOString()
        const { data } = await supabase.from('appointments').select('start_time, end_time, staff_id')
          .gte('start_time', dayStart).lte('start_time', dayEnd).not('status', 'in', '("cancelled","no_show")')
        if (data) existing = data.map(a => ({
          start: new Date(a.start_time).getHours() * 60 + new Date(a.start_time).getMinutes(),
          end: new Date(a.end_time).getHours() * 60 + new Date(a.end_time).getMinutes(),
        }))
      }
      if (!cancelled) {
        setTimeSlots(generateSlots(settings, longestDuration, existing))
        setLoadingSlots(false)
      }
    }
    fetchSlots().catch(() => { if (!cancelled) setLoadingSlots(false) })
    return () => { cancelled = true }
  }, [selectedDate, longestDuration])

  const groupedSlots = {
    morning: timeSlots.filter(s => s.hour < 12),
    afternoon: timeSlots.filter(s => s.hour >= 12),
  }

  const submitGroupBooking = async () => {
    setLoading(true)
    try {
      const dateStr = selectedDate.toLocaleDateString('en-CA')
      const startMin = selectedTime.hour * 60 + selectedTime.minute
      const startISO = new Date(`${dateStr}T${String(selectedTime.hour).padStart(2,'0')}:${String(selectedTime.minute).padStart(2,'0')}:00${melOffset(dateStr)}`).toISOString()
      let refs = []

      const upsertClient = async (c) => {
        if (!supabase || !c.email) return null
        const { data: ex } = await supabase.from('clients').select('id').eq('email', c.email).maybeSingle()
        if (ex) return ex.id
        const { data: nc, error } = await supabase.from('clients').insert({ first_name: c.firstName, last_name: c.lastName || null, email: c.email || null, phone: c.mobile || null }).select('id').single()
        if (error) throw error
        return nc.id
      }

      for (let i = 0; i < groupSize; i++) {
        const svc = allSoloServices.find(s => s.id === guestServices[i])
        if (!svc) continue
        const endMin = startMin + svc.duration
        const endISO = new Date(`${dateStr}T${String(Math.floor(endMin/60)).padStart(2,'0')}:${String(endMin%60).padStart(2,'0')}:00${melOffset(dateStr)}`).toISOString()
        const staffId = staff[i % staff.length]?.id ?? null

        if (supabase) {
          const clientId = await upsertClient(guestDetails[i])
          const { data: appt, error: aErr } = await supabase.from('appointments').insert({
            location_id: selectedLocation?.id ?? '00000000-0000-0000-0000-000000000001',
            client_id: clientId, staff_id: staffId,
            start_time: startISO, end_time: endISO,
            duration_mins: svc.duration, total_price: svc.price,
            deposit_paid: svc.price, status: 'confirmed',
            notes: `Group booking — ${groupSize} guests`, booked_online: true,
          }).select('id').single()
          if (aErr) throw aErr
          await supabase.from('appointment_services').insert([{ appointment_id: appt.id, service_name: svc.name, duration_mins: svc.duration, price: svc.price, sort_order: 0 }])
          await supabase.from('invoices').insert({ appointment_id: appt.id, client_id: clientId, subtotal: svc.price, total: svc.price, amount_paid: svc.price, status: 'paid' })
          refs.push(`VH${appt.id.slice(-6).toUpperCase()}`)
        } else {
          refs.push(`VH${Date.now().toString().slice(-6)}`)
        }
      }
      setBookingRef(refs[0])
      setGStep('confirmed')
    } catch (err) {
      console.error(err)
      alert(`Something went wrong: ${err?.message || JSON.stringify(err)}`)
    } finally {
      setLoading(false)
    }
  }

  const today = new Date(); today.setHours(0,0,0,0)
  const { year, month } = calMonth
  const firstDay = new Date(year, month, 1).getDay()
  const daysInMonth = getDaysInMonth(year, month)

  if (gStep === 'confirmed') {
    const endMin = selectedTime.hour * 60 + selectedTime.minute + longestDuration
    return (
      <div style={{...S.stepWrap, textAlign: 'center'}}>
        <div style={S.confirmIcon}>✓</div>
        <h2 style={S.stepTitle}>You're all booked in!</h2>
        <p style={S.stepSub}>Confirmations have been sent to each guest</p>
        <div style={S.confirmCard}>
          <div style={S.confirmRef}>Booking ref: {bookingRef}</div>
          <div style={S.confirmService}>{groupSize} guests · {fmtDate(selectedDate)}</div>
          <div style={S.confirmMeta}>{fmtTime(selectedTime.hour, selectedTime.minute)} – {fmtTime(Math.floor(endMin/60), endMin%60)}</div>
          <div style={{...S.confirmMeta, marginTop: 12, fontWeight: 600}}>Total: ${totalPrice} (paid in full)</div>
        </div>
        <p style={S.confirmAddress}>{settings.businessName}<br />{settings.businessAddress}</p>
        <button style={S.ghostBtn} onClick={onDone}>Make another booking</button>
      </div>
    )
  }

  if (gStep === 'size') {
    return (
      <div style={{...S.stepWrap, textAlign: 'center'}}>
        <h2 style={S.stepTitle}>How many guests?</h2>
        <p style={S.stepSub}>We have three treatment rooms — up to 3 friends can be seen at the same time</p>
        <div style={{ display: 'flex', gap: 16, justifyContent: 'center', marginTop: 32 }}>
          {[2, 3].map(n => (
            <button key={n} style={{...S.whoCard, maxWidth: 160, ...(groupSize === n ? { borderColor: '#904C21', background: '#FBF5EA' } : {})}}
              onClick={() => setGroupSize(n)}>
              <div style={S.whoTitle}>{n} guests</div>
            </button>
          ))}
        </div>
        <div style={{...S.btnRow, marginTop: 32, justifyContent: 'center'}}>
          <button style={S.ghostBtn} onClick={onBack}>Back</button>
          <button style={S.primaryBtn} onClick={() => setGStep('services')}>Continue</button>
        </div>
      </div>
    )
  }

  if (gStep === 'services') {
    const allSelected = guests.every(i => guestServices[i])
    return (
      <div style={S.stepWrap}>
        <h2 style={S.stepTitle}>Select a service for each guest</h2>
        <p style={S.stepSub}>Each guest can choose any treatment they like</p>
        {guests.map(i => (
          <div key={i} style={{ marginBottom: 24 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: '#904C21', textTransform: 'uppercase', letterSpacing: 1, marginBottom: 10 }}>Guest {i + 1}</div>
            <select
              style={{...S.input, cursor: 'pointer'}}
              value={guestServices[i] || ''}
              onChange={e => { const next = [...guestServices]; next[i] = e.target.value || null; setGuestServices(next) }}
            >
              <option value="">— Select a service —</option>
              {soloCategories.map(cat => (
                <optgroup key={cat.id} label={cat.name}>
                  {cat.services.map(svc => (
                    <option key={svc.id} value={svc.id}>{svc.name} · {fmt(svc.duration)} · ${svc.price}</option>
                  ))}
                </optgroup>
              ))}
            </select>
          </div>
        ))}
        <div style={S.btnRow}>
          <button style={S.ghostBtn} onClick={() => setGStep('size')}>Back</button>
          <button style={{...S.primaryBtn, ...(!allSelected ? S.btnDisabled : {})}} disabled={!allSelected} onClick={() => setGStep('datetime')}>Continue</button>
        </div>
      </div>
    )
  }

  if (gStep === 'datetime') {
    return (
      <div style={S.stepWrap}>
        <h2 style={S.stepTitle}>Choose a date & time</h2>
        <p style={S.stepSub}>All guests will be seen at the same time</p>
        <div style={S.calendar}>
          <div style={S.calHeader}>
            <button style={S.calNav} onClick={() => setCalMonth(p => { const d = new Date(p.year, p.month - 1, 1); return { year: d.getFullYear(), month: d.getMonth() } })}>‹</button>
            <span style={S.calMonthLabel}>{MONTHS[month]} {year}</span>
            <button style={S.calNav} onClick={() => setCalMonth(p => { const d = new Date(p.year, p.month + 1, 1); return { year: d.getFullYear(), month: d.getMonth() } })}>›</button>
          </div>
          <div style={S.calGrid}>
            {DAYS.map(d => <div key={d} style={S.calDayLbl}>{d}</div>)}
            {Array.from({ length: firstDay }).map((_, i) => <div key={`e${i}`} />)}
            {Array.from({ length: daysInMonth }).map((_, i) => {
              const day = i + 1; const date = new Date(year, month, day); const past = date < today
              return (
                <button key={day} disabled={past} onClick={() => { if (!past) { setSelectedDate(date); setSelectedTime(null) } }}
                  style={{ ...S.calDay, ...(past ? S.calDayPast : {}), ...(selectedDate?.getDate() === day && selectedDate?.getMonth() === month ? S.calDaySelected : {}) }}>
                  {day}
                </button>
              )
            })}
          </div>
        </div>
        {selectedDate && (
          <div style={S.timeSection}>
            <h3 style={S.timeSectionTitle}>{fmtDate(selectedDate)}</h3>
            {loadingSlots ? <p style={S.loadingText}>Finding available times…</p> : (
              <>
                {groupedSlots.morning.length > 0 && (
                  <div style={{ marginBottom: 20 }}>
                    <div style={S.timeGroupLabel}>Morning</div>
                    <div style={S.timeGrid}>
                      {groupedSlots.morning.map(slot => {
                        const sel = selectedTime?.hour === slot.hour && selectedTime?.minute === slot.minute
                        return <button key={`${slot.hour}:${slot.minute}`} style={{...S.timeSlot, ...(sel ? S.timeSlotSel : {})}} onClick={() => setSelectedTime(slot)}>{fmtTime(slot.hour, slot.minute)}</button>
                      })}
                    </div>
                  </div>
                )}
                {groupedSlots.afternoon.length > 0 && (
                  <div>
                    <div style={S.timeGroupLabel}>Afternoon</div>
                    <div style={S.timeGrid}>
                      {groupedSlots.afternoon.map(slot => {
                        const sel = selectedTime?.hour === slot.hour && selectedTime?.minute === slot.minute
                        return <button key={`${slot.hour}:${slot.minute}`} style={{...S.timeSlot, ...(sel ? S.timeSlotSel : {})}} onClick={() => setSelectedTime(slot)}>{fmtTime(slot.hour, slot.minute)}</button>
                      })}
                    </div>
                  </div>
                )}
                {!loadingSlots && groupedSlots.morning.length === 0 && groupedSlots.afternoon.length === 0 && (
                  <p style={S.noSlots}>No availability on this day — please try another date.</p>
                )}
              </>
            )}
          </div>
        )}
        <div style={S.btnRow}>
          <button style={S.ghostBtn} onClick={() => setGStep('services')}>Back</button>
          <button style={{...S.primaryBtn, ...(!selectedDate || !selectedTime ? S.btnDisabled : {})}} disabled={!selectedDate || !selectedTime} onClick={() => { setCurrentGuest(0); setGStep('details') }}>Continue</button>
        </div>
      </div>
    )
  }

  if (gStep === 'details') {
    const det = guestDetails[currentGuest]
    const setDet = (field) => (e) => {
      const next = [...guestDetails]; next[currentGuest] = { ...next[currentGuest], [field]: e.target.value }; setGuestDetails(next)
    }
    const canContinue = det.firstName && det.lastName && det.email && det.mobile
    const isLast = currentGuest === groupSize - 1
    return (
      <div style={S.stepWrap}>
        <h2 style={S.stepTitle}>Guest {currentGuest + 1} details</h2>
        <p style={S.stepSub}>{allSoloServices.find(s => s.id === guestServices[currentGuest])?.name}</p>
        <div style={S.formRow}>
          <div style={S.formField}><label style={S.fieldLabel}>First name *</label><input style={S.input} value={det.firstName} onChange={setDet('firstName')} placeholder="First name" /></div>
          <div style={S.formField}><label style={S.fieldLabel}>Last name *</label><input style={S.input} value={det.lastName} onChange={setDet('lastName')} placeholder="Last name" /></div>
        </div>
        <div style={S.formField}><label style={S.fieldLabel}>Email *</label><input style={S.input} type="email" value={det.email} onChange={setDet('email')} placeholder="their@email.com" /></div>
        <div style={S.formField}><label style={S.fieldLabel}>Mobile *</label><input style={S.input} type="tel" value={det.mobile} onChange={setDet('mobile')} placeholder="04XX XXX XXX" /></div>
        <div style={S.btnRow}>
          <button style={S.ghostBtn} onClick={() => currentGuest === 0 ? setGStep('datetime') : setCurrentGuest(g => g - 1)}>Back</button>
          <button style={{...S.primaryBtn, ...(!canContinue ? S.btnDisabled : {})}} disabled={!canContinue}
            onClick={() => isLast ? setGStep('payment') : setCurrentGuest(g => g + 1)}>
            {isLast ? 'Review booking' : `Next — Guest ${currentGuest + 2}`}
          </button>
        </div>
      </div>
    )
  }

  if (gStep === 'payment') {
    const endMin = selectedTime.hour * 60 + selectedTime.minute + longestDuration
    return (
      <div style={S.stepWrap}>
        <h2 style={S.stepTitle}>Review & confirm</h2>
        <div style={S.summaryCard}>
          <div style={S.summarySection}>
            <div style={S.summaryLabel}>Services</div>
            {guests.map(i => {
              const svc = allSoloServices.find(s => s.id === guestServices[i])
              return <div key={i} style={S.summaryRow}><span>Guest {i+1} — {svc?.name}</span><span>${svc?.price}</span></div>
            })}
            <div style={{...S.summaryRow, ...S.summaryTotal}}><span>Total</span><span>${totalPrice}</span></div>
          </div>
          <div style={S.summarySection}>
            <div style={S.summaryLabel}>Appointment</div>
            <div style={S.summaryRow}><span>Date</span><span>{fmtDate(selectedDate)}</span></div>
            <div style={S.summaryRow}><span>Time</span><span>{fmtTime(selectedTime.hour, selectedTime.minute)} – {fmtTime(Math.floor(endMin/60), endMin%60)}</span></div>
            <div style={S.summaryRow}><span>Guests</span><span>{groupSize}</span></div>
          </div>
          {guests.map(i => (
            <div key={i} style={S.summarySection}>
              <div style={S.summaryLabel}>Guest {i + 1}</div>
              <div style={S.summaryRow}><span>Name</span><span>{guestDetails[i].firstName} {guestDetails[i].lastName}</span></div>
              <div style={S.summaryRow}><span>Email</span><span>{guestDetails[i].email}</span></div>
            </div>
          ))}
        </div>
        <div style={S.depositBox}>
          <div style={S.depositTitle}>Payment required to confirm</div>
          <div style={S.depositAmount}>${totalPrice} due now</div>
          <div style={S.depositNote}>Full payment required for group bookings.</div>
        </div>
        <div style={S.stripeBox}>
          <p style={S.stripeNote}>⚠️ Online payment not yet configured. Your booking will be confirmed and we'll collect payment at your appointment.</p>
        </div>
        <div style={S.btnRow}>
          <button style={S.ghostBtn} onClick={() => { setCurrentGuest(groupSize - 1); setGStep('details') }} disabled={loading}>Back</button>
          <button style={S.primaryBtn} onClick={submitGroupBooking} disabled={loading}>{loading ? 'Confirming…' : 'Confirm booking'}</button>
        </div>
      </div>
    )
  }

  return null
}

// ── Payment Page (/pay/VHXXXXXX) ──────────────────────────────────────────────
// ── Consultation form page (client opens it from the link in their email) ──────
function ConsultPage({ token }) {
  const [info, setInfo] = useState(null)
  const [answers, setAnswers] = useState({})
  const [error, setError] = useState('')
  const [sending, setSending] = useState(false)
  const [done, setDone] = useState(false)

  useEffect(() => {
    fetch(`/api/consult?t=${encodeURIComponent(token)}`).then(r => r.json().then(j => ({ ok: r.ok, j })))
      .then(({ ok, j }) => {
        if (!ok) { setError(j.error || 'This form link is not valid.'); return }
        setInfo(j); setDone(j.done)
        setAnswers({ name: j.fullName || '' })
      }).catch(() => setError('Could not load the form. Please check your connection and try again.'))
  }, [token])

  const set = (id, v) => setAnswers(a => ({ ...a, [id]: v }))
  const submit = async () => {
    setError('')
    const missing = info.form.fields.filter(f => f.required && (f.type === 'consent' ? answers[f.id] !== true : !String(answers[f.id] || '').trim()))
    if (missing.length) { setError(`Please complete: ${missing.map(f => f.label).join('; ')}`); return }
    setSending(true)
    try {
      const r = await fetch('/api/consult', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ t: token, answers }) })
      const j = await r.json()
      if (!r.ok) throw new Error(j.error || 'Something went wrong.')
      setDone(true); window.scrollTo(0, 0)
    } catch (e) { setError(e.message) }
    finally { setSending(false) }
  }

  const wrap = (children) => (
    <div style={{ minHeight: '100vh', background: '#F5EFE6', padding: '32px 16px', fontFamily: "'Cormorant Garamond', Georgia, serif", color: WALNUT }}>
      <div style={{ maxWidth: 560, margin: '0 auto', background: '#FBF8F3', border: `1px solid ${BORDER}`, borderRadius: 12, padding: '28px 22px' }}>
        <div style={{ textAlign: 'center', letterSpacing: 3, fontSize: 13, color: SAGE }}>VIHARA HEAD SPA</div>
        {children}
      </div>
    </div>
  )
  const body = { fontFamily: 'system-ui, -apple-system, sans-serif', fontSize: 15, color: WALNUT }

  if (error && !info) return wrap(<p style={{ ...body, textAlign: 'center', marginTop: 24 }}>{error}</p>)
  if (!info) return wrap(<p style={{ ...body, textAlign: 'center', marginTop: 24, color: SAGE }}>Loading your form…</p>)
  const when = new Date(info.start)
  const whenLabel = `${when.toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long' })} at ${fmtTime(when.getHours(), when.getMinutes())}`
  const locName = LOCATIONS.find(l => l.id === info.locationId)?.name
  if (done) return wrap(<>
    <h1 style={{ fontWeight: 400, textAlign: 'center', fontSize: 28, margin: '16px 0 8px' }}>Thank you{info.firstName ? `, ${info.firstName}` : ''}</h1>
    <p style={{ ...body, textAlign: 'center', lineHeight: 1.6 }}>{info.form.thanks}</p>
    <p style={{ ...body, textAlign: 'center', color: SAGE, fontSize: 14 }}>{info.treatment} · {whenLabel}{locName ? ` · Vihara ${locName}` : ''}</p>
  </>)

  const box = { width: '100%', boxSizing: 'border-box', padding: '11px 12px', borderRadius: 8, border: `1px solid ${BORDER}`, background: WHITE, fontSize: 15, fontFamily: 'system-ui, -apple-system, sans-serif', color: WALNUT }
  const opt = (on) => ({ display: 'flex', alignItems: 'flex-start', gap: 10, padding: '10px 12px', borderRadius: 8, border: `1.5px solid ${on ? WALNUT : BORDER}`, background: on ? CREAM : WHITE, cursor: 'pointer', ...body, fontSize: 14, lineHeight: 1.4 })
  return wrap(<>
    <h1 style={{ fontWeight: 400, textAlign: 'center', fontSize: 28, margin: '16px 0 6px' }}>{info.form.title}</h1>
    <p style={{ ...body, textAlign: 'center', color: SAGE, fontSize: 14, margin: '0 0 22px' }}>{info.treatment} · {whenLabel}{locName ? ` · Vihara ${locName}` : ''}</p>
    <p style={{ ...body, lineHeight: 1.6, marginBottom: 20 }}>{info.firstName ? `Hi ${info.firstName}, w` : 'W'}e'd love to know a little about you before your visit, so we can tailor your ritual to you. Everything you share stays private with our therapists.</p>
    {info.form.fields.map(f => {
      if (f.showIf && answers[f.showIf[0]] !== f.showIf[1]) return null
      if (f.type === 'note') return <p key={f.id} style={{ ...body, fontSize: 13, color: SAGE, margin: '-10px 0 18px', fontStyle: 'italic' }}>{f.label}</p>
      return (
        <div key={f.id} style={{ marginBottom: 20 }}>
          {f.type !== 'consent' && <label style={{ ...body, display: 'block', fontWeight: 600, marginBottom: 8, lineHeight: 1.4 }}>{f.label}{f.required ? ' *' : ''}</label>}
          {f.type === 'text' && <input style={box} value={answers[f.id] || ''} onChange={e => set(f.id, e.target.value)} />}
          {f.type === 'textarea' && <textarea style={{ ...box, minHeight: 80, resize: 'vertical' }} value={answers[f.id] || ''} onChange={e => set(f.id, e.target.value)} />}
          {f.type === 'single' && (
            <div style={{ display: 'grid', gap: 6 }}>
              {f.options.map(o => (
                <label key={o} style={opt(answers[f.id] === o)}>
                  <input type="radio" name={f.id} checked={answers[f.id] === o} onChange={() => set(f.id, o)} style={{ marginTop: 2 }} />{o}
                </label>
              ))}
            </div>
          )}
          {f.type === 'multi' && (
            <div style={{ display: 'grid', gap: 6 }}>
              {f.options.map(o => { const on = (answers[f.id] || []).includes(o); return (
                <label key={o} style={opt(on)}>
                  <input type="checkbox" checked={on} onChange={e => set(f.id, e.target.checked ? [...(answers[f.id] || []), o] : (answers[f.id] || []).filter(x => x !== o))} style={{ marginTop: 2 }} />{o}
                </label>
              ) })}
            </div>
          )}
          {f.type === 'consent' && (
            <label style={opt(answers[f.id] === true)}>
              <input type="checkbox" checked={answers[f.id] === true} onChange={e => set(f.id, e.target.checked)} style={{ marginTop: 2 }} />
              <span>{f.label} *</span>
            </label>
          )}
        </div>
      )
    })}
    {error && <div style={{ ...body, color: '#c0392b', fontSize: 14, padding: '10px 12px', background: '#fdf0ee', borderRadius: 8, marginBottom: 12 }}>{error}</div>}
    <button onClick={submit} disabled={sending} style={{ width: '100%', padding: '14px 0', borderRadius: 8, border: 'none', background: WALNUT, color: '#FBF8F3', fontSize: 17, cursor: 'pointer', fontFamily: 'inherit', opacity: sending ? 0.7 : 1 }}>{sending ? 'Sending…' : 'Send my form'}</button>
  </>)
}

function PaymentPage({ payRef }) {
  const [appt, setAppt] = useState(null)
  const [loading, setLoading] = useState(true)
  const [svcs, setSvcs] = useState([])

  useEffect(() => {
    if (!supabase || !payRef) { setLoading(false); return }
    const shortId = payRef.replace('VH', '').toLowerCase()
    supabase.from('appointments')
      .select('id, start_time, end_time, total_price, status, clients(first_name, last_name)')
      .ilike('id', `%${shortId}`)
      .maybeSingle()
      .then(async ({ data }) => {
        if (data) {
          setAppt(data)
          const { data: svcData } = await supabase.from('appointment_services').select('service_name, duration_mins, price').eq('appointment_id', data.id)
          setSvcs(svcData || [])
        }
        setLoading(false)
      })
  }, [payRef])

  if (loading) return <div style={{ minHeight:'100vh', display:'flex', alignItems:'center', justifyContent:'center', fontFamily:"'Cormorant Garamond', Georgia, serif", fontSize:18, color:'#8A7060' }}>Loading…</div>

  const start = appt ? new Date(appt.start_time) : null

  return (
    <div style={{ minHeight:'100vh', background:'#FAF6F0', fontFamily:"'Cormorant Garamond', Georgia, serif", display:'flex', alignItems:'center', justifyContent:'center', padding:24 }}>
      <div style={{ background:'#FFF', borderRadius:16, padding:'40px 36px', maxWidth:480, width:'100%', boxShadow:'0 8px 40px rgba(0,0,0,0.08)', border:'1px solid #E8DDD0' }}>
        <div style={{ fontSize:22, fontWeight:700, color:'#3C2A1E', marginBottom:4 }}>Vihara Head Spa</div>
        <div style={{ fontSize:14, color:'#7A9278', marginBottom:28 }}>& Blow Dry Lounge · Parkdale VIC</div>

        {!appt ? (
          <div style={{ color:'#c0392b', fontSize:15 }}>Booking not found. Please check the link and try again.</div>
        ) : (
          <>
            <div style={{ fontSize:18, fontWeight:600, color:'#3C2A1E', marginBottom:20 }}>Invoice — {payRef}</div>
            <div style={{ background:'#FAF6F0', borderRadius:10, padding:'16px 20px', marginBottom:24 }}>
              <div style={{ display:'flex', justifyContent:'space-between', fontSize:14, marginBottom:8, color:'#3C2A1E' }}>
                <span style={{ color:'#7A9278' }}>Client</span>
                <span>{appt.clients?.first_name} {appt.clients?.last_name}</span>
              </div>
              <div style={{ display:'flex', justifyContent:'space-between', fontSize:14, marginBottom:8, color:'#3C2A1E' }}>
                <span style={{ color:'#7A9278' }}>Date</span>
                <span>{start?.toLocaleDateString('en-AU', { weekday:'long', day:'numeric', month:'long' })}</span>
              </div>
              <div style={{ display:'flex', justifyContent:'space-between', fontSize:14, marginBottom:8, color:'#3C2A1E' }}>
                <span style={{ color:'#7A9278' }}>Time</span>
                <span>{start ? fmtTime(start.getHours(), start.getMinutes()) : '—'}</span>
              </div>
              {svcs.map((s, i) => (
                <div key={i} style={{ display:'flex', justifyContent:'space-between', fontSize:14, marginBottom:4, color:'#3C2A1E' }}>
                  <span style={{ color:'#7A9278' }}>{i === 0 ? 'Service' : 'Add-on'}</span>
                  <span>{s.service_name} — ${s.price}</span>
                </div>
              ))}
              <div style={{ display:'flex', justifyContent:'space-between', fontSize:16, fontWeight:700, marginTop:12, paddingTop:12, borderTop:'1px solid #E8DDD0', color:'#3C2A1E' }}>
                <span>Total due</span>
                <span style={{ color:'#C4A35A' }}>${appt.total_price}</span>
              </div>
            </div>
            <div style={{ background:'#FBF5EA', border:'1px solid #E8DDD0', borderRadius:10, padding:'16px 20px', fontSize:13, color:'#5C3D25', lineHeight:1.7 }}>
              <div style={{ fontWeight:600, marginBottom:6 }}>How to pay</div>
              Online card payment is coming soon. In the meantime, please transfer <strong>${appt.total_price}</strong> using your booking reference <strong>{payRef}</strong> as the description, and we'll confirm your booking via email or SMS.
              <div style={{ marginTop:12, fontSize:12, color:'#8A7060' }}>Questions? Email us at hello@viharaheadspa.com.au or call 0439 279 285.</div>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

// ── Admin PIN Entry ───────────────────────────────────────────────────────────
// Staff login (email + password, set up in Supabase → Authentication → Users)
function AdminLogin({ onSuccess }) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const login = async () => {
    if (!supabase) { setError('Booking database is not connected.'); return }
    setBusy(true); setError('')
    const { error } = await supabase.auth.signInWithPassword({ email: email.trim(), password })
    setBusy(false)
    if (error) { setError('Email or password is incorrect.'); setPassword(''); return }
    onSuccess()
  }
  return (
    <div style={{ minHeight: '100vh', background: WALNUT, display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: "'Cormorant Garamond', Georgia, serif" }}>
      <div style={{ background: WHITE, borderRadius: 16, padding: '48px 40px', width: 340, textAlign: 'center', boxShadow: '0 8px 40px rgba(0,0,0,0.18)' }}>
        <div style={{ fontSize: 24, fontWeight: 700, color: WALNUT, marginBottom: 6 }}>Vihara Admin</div>
        <div style={{ fontSize: 14, color: SAGE, marginBottom: 28 }}>Staff login</div>
        <input type="email" autoComplete="username" placeholder="Email" value={email}
          onChange={e => setEmail(e.target.value)} style={{ ...S.input, marginBottom: 12 }} autoFocus />
        <input type="password" autoComplete="current-password" placeholder="Password" value={password}
          onChange={e => setPassword(e.target.value)} onKeyDown={e => e.key === 'Enter' && login()}
          style={{ ...S.input, marginBottom: 16 }} />
        {error && <div style={{ color: '#c0392b', fontSize: 13, marginBottom: 12 }}>{error}</div>}
        <button style={{ ...S.primaryBtn, width: '100%' }} onClick={login} disabled={busy}>{busy ? 'Logging in…' : 'Log in'}</button>
      </div>
    </div>
  )
}

function AdminPinEntry({ correctPin, onSuccess }) {
  const [pin, setPin] = useState('')
  const [error, setError] = useState(false)
  const check = () => {
    if (pin === correctPin) { onSuccess() }
    else { setError(true); setPin(''); setTimeout(() => setError(false), 1500) }
  }
  return (
    <div style={{ minHeight: '100vh', background: WALNUT, display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: "'Cormorant Garamond', Georgia, serif" }}>
      <div style={{ background: WHITE, borderRadius: 16, padding: '48px 40px', width: 320, textAlign: 'center', boxShadow: '0 8px 40px rgba(0,0,0,0.18)' }}>
        <div style={{ fontSize: 24, fontWeight: 700, color: WALNUT, marginBottom: 6 }}>Vihara Admin</div>
        <div style={{ fontSize: 14, color: SAGE, marginBottom: 32 }}>Enter your PIN to continue</div>
        <input
          type="password" inputMode="numeric" maxLength={8}
          value={pin} onChange={e => setPin(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && check()}
          placeholder="PIN"
          style={{ ...S.input, textAlign: 'center', fontSize: 22, letterSpacing: 8, marginBottom: 16, border: error ? '1.5px solid #c0392b' : `1.5px solid ${BORDER}` }}
          autoFocus
        />
        {error && <div style={{ color: '#c0392b', fontSize: 13, marginBottom: 12 }}>Incorrect PIN</div>}
        <button style={{ ...S.primaryBtn, width: '100%' }} onClick={check}>Unlock</button>
      </div>
    </div>
  )
}

// ── Admin Panel ───────────────────────────────────────────────────────────────

// ── Admin: Gift Cards ─────────────────────────────────────────────────────────
// ── Admin: Days off ───────────────────────────────────────────────────────────
// Mark a therapist as away on a date (holidays, sick days). Online booking
// won't offer them that day. Existing bookings are not changed — move those by hand.
function AdminDaysOff({ staff }) {
  const [rows, setRows] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [form, setForm] = useState({ staff_id: '', from: '', to: '', note: '' })
  const [saving, setSaving] = useState(false)
  const todayStr = new Date().toLocaleDateString('en-CA')
  const nameOf = (id) => staff.find(s => s.id === id)?.name || 'Unknown'

  async function load() {
    if (!supabase) { setLoading(false); return }
    setLoading(true)
    const { data, error } = await supabase.from('staff_days_off')
      .select('id, staff_id, off_date, note')
      .gte('off_date', todayStr)
      .order('off_date')
    if (error) setError('Could not load days off: ' + error.message)
    setRows(data || [])
    setLoading(false)
  }
  useEffect(() => { load() }, [])

  async function add() {
    setError('')
    if (!form.staff_id || !form.from) { setError('Choose a therapist and a date.'); return }
    const to = form.to || form.from
    if (to < form.from) { setError('The end date is before the start date.'); return }
    const dates = []
    for (let d = new Date(form.from + 'T12:00:00Z'); d.toISOString().slice(0, 10) <= to; d.setUTCDate(d.getUTCDate() + 1)) {
      dates.push(d.toISOString().slice(0, 10))
      if (dates.length > 62) { setError('Please add at most two months at a time.'); return }
    }
    setSaving(true)
    const { error } = await supabase.from('staff_days_off').upsert(
      dates.map(off_date => ({ staff_id: form.staff_id, off_date, note: form.note || null })),
      { onConflict: 'staff_id,off_date' }
    )
    setSaving(false)
    if (error) { setError('Could not save: ' + error.message); return }
    setForm({ staff_id: form.staff_id, from: '', to: '', note: '' })
    load()
  }

  async function remove(id) {
    const { error } = await supabase.from('staff_days_off').delete().eq('id', id)
    if (error) { setError('Could not remove: ' + error.message); return }
    load()
  }

  const field = { padding: '8px 12px', border: '1.5px solid #D4C5B0', borderRadius: 8, fontSize: 14, fontFamily: 'inherit', background: '#FAF6F0', color: '#3C2A1E' }
  const fmtDay = (d) => new Date(d + 'T12:00:00Z').toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })

  return (
    <div>
      <h2 style={{ fontFamily: '"Cormorant Garamond", serif', fontSize: 28, color: '#3C2A1E', fontWeight: 600, marginBottom: 6 }}>Days off</h2>
      <p style={{ color: '#8A7060', fontSize: 14, marginBottom: 20 }}>
        Clients can't book a therapist on their days off. Bookings already made for those days stay as they are — please move them yourself.
      </p>

      <div style={{ ...S.adminCard, padding: 20, display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13, color: '#8A7060' }}>Therapist
          <select style={field} value={form.staff_id} onChange={e => setForm(f => ({ ...f, staff_id: e.target.value }))}>
            <option value="">Choose…</option>
            {staff.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </label>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13, color: '#8A7060' }}>From
          <input type="date" style={field} min={todayStr} value={form.from} onChange={e => setForm(f => ({ ...f, from: e.target.value }))} />
        </label>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13, color: '#8A7060' }}>To (optional)
          <input type="date" style={field} min={form.from || todayStr} value={form.to} onChange={e => setForm(f => ({ ...f, to: e.target.value }))} />
        </label>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13, color: '#8A7060', flex: 1, minWidth: 160 }}>Note (optional)
          <input type="text" style={field} placeholder="e.g. Holiday" value={form.note} onChange={e => setForm(f => ({ ...f, note: e.target.value }))} />
        </label>
        <button style={{ background: '#3C2A1E', color: '#FAF6F0', border: 'none', borderRadius: 8, padding: '10px 20px', fontSize: 14, cursor: 'pointer', fontFamily: 'inherit' }}
          onClick={add} disabled={saving}>{saving ? 'Saving…' : 'Add day off'}</button>
      </div>
      {error && <p style={{ color: '#c0392b', fontSize: 14 }}>{error}</p>}

      <div style={S.adminCard}>
        {loading ? <p style={{ padding: 20, color: '#8A7060' }}>Loading…</p> :
          rows.length === 0 ? <p style={{ padding: 20, color: '#8A7060' }}>No upcoming days off.</p> :
          rows.map(r => (
            <div key={r.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '12px 20px', borderBottom: '1px solid #EFE6DA' }}>
              <div>
                <strong style={{ color: '#3C2A1E' }}>{nameOf(r.staff_id)}</strong>
                <span style={{ color: '#8A7060', marginLeft: 12 }}>{fmtDay(r.off_date)}</span>
                {r.note && <span style={{ color: '#9A8878', marginLeft: 12, fontStyle: 'italic' }}>{r.note}</span>}
              </div>
              <button style={{ background: 'none', border: '1px solid #D4C5B0', borderRadius: 6, padding: '4px 12px', color: '#8A7060', cursor: 'pointer', fontFamily: 'inherit' }}
                onClick={() => remove(r.id)}>Remove</button>
            </div>
          ))}
      </div>
    </div>
  )
}

function AdminGiftCards() {
  const [cards, setCards] = useState([])
  const [loading, setLoading] = useState(true)
  const [showForm, setShowForm] = useState(false)
  const [saving, setSaving] = useState(false)
  const [form, setForm] = useState({ recipient_name: '', recipient_email: '', purchaser_name: '', amount: '', notes: '', expires_at: '' })
  const [paidBy, setPaidBy] = useState('card')
  const [saleLoc, setSaleLoc] = useState(LOC_CHOICES[0][0])
  const [saleErr, setSaleErr] = useState('')

  async function getSupabase() {
    return supabase
  }

  async function loadCards() {
    setLoading(true)
    const sb = await getSupabase()
    if (!sb) { setLoading(false); return }
    const { data } = await sb.from('gift_cards').select('*').order('created_at', { ascending: false })
    setCards(data || [])
    setLoading(false)
  }

  useEffect(() => { loadCards() }, [])


  async function createCard() {
    if (!form.amount || !form.recipient_name) return
    setSaving(true)
    const sb = await getSupabase()
    if (!sb) { setSaving(false); return }
    const code = await genGiftCode()
    const amt = parseFloat(form.amount)
    setSaleErr('')
    // Record the sale as a payment so it shows in Reports and End of day
    if (paidBy !== 'none') {
      const { data: inv, error: iErr } = await sb.from('invoices').insert({
        client_id: null, subtotal: amt, total: amt, amount_paid: amt, status: 'paid', paid_at: new Date().toISOString(),
        notes: `Gift card sale ${code}${form.purchaser_name ? ' — ' + form.purchaser_name : ''}`,
      }).select('id').single()
      if (iErr) { setSaleErr(`Could not save: ${iErr.message}`); setSaving(false); return }
      const row = { invoice_id: inv.id, amount: amt, method: paidBy, reference: `Gift card sale ${code}`, location_id: saleLoc }
      let { error: pErr } = await sb.from('payments').insert(row)
      if (pErr && /location_id/.test(pErr.message)) { delete row.location_id; ({ error: pErr } = await sb.from('payments').insert(row)) }
      if (pErr) { setSaleErr(`Could not save: ${pErr.message}`); setSaving(false); return }
    }
    await sb.from('gift_cards').insert({
      code,
      amount: amt,
      remaining: amt,
      recipient_name: form.recipient_name,
      recipient_email: form.recipient_email || null,
      purchaser_name: form.purchaser_name || null,
      notes: form.notes || null,
      expires_at: form.expires_at || null,
      is_active: true,
    })
    setForm({ recipient_name: '', recipient_email: '', purchaser_name: '', amount: '', notes: '', expires_at: '' })
    setShowForm(false)
    setSaving(false)
    loadCards()
  }

  async function voidCard(id) {
    const sb = await getSupabase()
    if (!sb) return
    await sb.from('gift_cards').update({ is_active: false }).eq('id', id)
    loadCards()
  }

  const inp = (field, placeholder, type='text') => (
    <input
      type={type}
      placeholder={placeholder}
      value={form[field]}
      onChange={e => setForm(f => ({...f, [field]: e.target.value}))}
      style={{ padding: '8px 12px', border: '1.5px solid #D4C5B0', borderRadius: 8, fontSize: 14, fontFamily: 'inherit', background: '#FAF6F0', color: '#3C2A1E', width: '100%' }}
    />
  )

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 24 }}>
        <h2 style={{ fontFamily: '"Cormorant Garamond", serif', fontSize: 28, color: '#3C2A1E', fontWeight: 600 }}>Gift Cards</h2>
        <button style={{ background: '#3C2A1E', color: '#FAF6F0', border: 'none', borderRadius: 8, padding: '10px 20px', fontSize: 14, cursor: 'pointer', fontFamily: 'inherit' }}
          onClick={() => setShowForm(s => !s)}>
          {showForm ? 'Cancel' : '+ Issue gift card'}
        </button>
      </div>

      {showForm && (
        <div style={{ background: '#FAF6F0', border: '1px solid #D4C5B0', borderRadius: 12, padding: 24, marginBottom: 24 }}>
          <h3 style={{ fontFamily: '"Cormorant Garamond", serif', fontSize: 20, color: '#3C2A1E', marginBottom: 16 }}>Issue New Gift Card</h3>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <div><label style={{ fontSize: 12, color: '#8A7060', display: 'block', marginBottom: 4 }}>Recipient name *</label>{inp('recipient_name', 'e.g. Sarah Chen')}</div>
            <div><label style={{ fontSize: 12, color: '#8A7060', display: 'block', marginBottom: 4 }}>Recipient email</label>{inp('recipient_email', 'sarah@example.com', 'email')}</div>
            <div><label style={{ fontSize: 12, color: '#8A7060', display: 'block', marginBottom: 4 }}>Purchased by</label>{inp('purchaser_name', 'e.g. Michael Chen')}</div>
            <div><label style={{ fontSize: 12, color: '#8A7060', display: 'block', marginBottom: 4 }}>Amount (AUD) *</label>{inp('amount', 'e.g. 252', 'number')}</div>
            <div><label style={{ fontSize: 12, color: '#8A7060', display: 'block', marginBottom: 4 }}>Expiry date</label>{inp('expires_at', '', 'date')}</div>
            <div><label style={{ fontSize: 12, color: '#8A7060', display: 'block', marginBottom: 4 }}>Notes</label>{inp('notes', 'e.g. Christmas gift')}</div>
          </div>
          <div style={{ marginTop: 12 }}>
            <label style={{ fontSize: 12, color: '#8A7060', display: 'block', marginBottom: 6 }}>Paid by *</label>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {[['card', 'Card (EFTPOS)'], ['cash', 'Cash'], ['bank_transfer', 'Bank transfer'], ['none', 'Not paid (complimentary / voucher)']].map(([k, l]) => (
                <button key={k} onClick={() => setPaidBy(k)} style={{ padding: '7px 12px', borderRadius: 8, border: `1px solid ${paidBy === k ? '#3C2A1E' : '#D4C5B0'}`, background: paidBy === k ? '#3C2A1E' : '#fff', color: paidBy === k ? '#fff' : '#3C2A1E', cursor: 'pointer', fontSize: 13, fontFamily: 'inherit' }}>{l}</button>
              ))}
            </div>
            <label style={{ fontSize: 12, color: '#8A7060', display: 'block', margin: '10px 0 6px' }}>Sold at</label>
            <div style={{ display: 'flex', gap: 6 }}>
              {LOC_CHOICES.map(([k, l]) => (
                <button key={k} onClick={() => setSaleLoc(k)} style={{ padding: '7px 12px', borderRadius: 8, border: `1px solid ${saleLoc === k ? '#3C2A1E' : '#D4C5B0'}`, background: saleLoc === k ? '#3C2A1E' : '#fff', color: saleLoc === k ? '#fff' : '#3C2A1E', cursor: 'pointer', fontSize: 13, fontFamily: 'inherit' }}>{l}</button>
              ))}
            </div>
            {saleErr && <div style={{ color: '#c0392b', fontSize: 13, marginTop: 8 }}>{saleErr}</div>}
          </div>
          <button
            style={{ marginTop: 16, background: '#C4A35A', color: '#FAF6F0', border: 'none', borderRadius: 8, padding: '10px 24px', fontSize: 14, cursor: 'pointer', fontFamily: 'inherit', opacity: saving ? 0.6 : 1 }}
            onClick={createCard} disabled={saving}>
            {saving ? 'Creating…' : 'Generate & save gift card'}
          </button>
          <p style={{ fontSize: 12, color: '#8A7060', marginTop: 10 }}>A unique code will be generated. Share it with the recipient manually or via email.</p>
        </div>
      )}

      {loading ? (
        <p style={{ color: '#8A7060' }}>Loading…</p>
      ) : cards.length === 0 ? (
        <p style={{ color: '#8A7060' }}>No gift cards issued yet.</p>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
            <thead>
              <tr style={{ borderBottom: '2px solid #D4C5B0' }}>
                {['Code','Recipient','Amount','Remaining','Expires','Status',''].map(h => (
                  <th key={h} style={{ textAlign: 'left', padding: '8px 12px', color: '#8A7060', fontWeight: 500, fontSize: 12 }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {cards.map(c => (
                <tr key={c.id} style={{ borderBottom: '1px solid #EDE5D8' }}>
                  <td style={{ padding: '10px 12px', fontFamily: 'monospace', fontWeight: 600, color: '#3C2A1E' }}>{c.code}</td>
                  <td style={{ padding: '10px 12px', color: '#3C2A1E' }}>{c.recipient_name}<br/><span style={{ fontSize: 11, color: '#8A7060' }}>{c.recipient_email || ''}</span></td>
                  <td style={{ padding: '10px 12px', color: '#3C2A1E' }}>${c.amount}</td>
                  <td style={{ padding: '10px 12px', color: c.remaining < c.amount ? '#C4A35A' : '#3C2A1E', fontWeight: 600 }}>${c.remaining}</td>
                  <td style={{ padding: '10px 12px', color: '#8A7060' }}>{c.expires_at ? new Date(c.expires_at).toLocaleDateString('en-AU') : '—'}</td>
                  <td style={{ padding: '10px 12px' }}>
                    <span style={{ padding: '3px 10px', borderRadius: 20, fontSize: 12, background: c.is_active ? '#e8f0e8' : '#f0e8e8', color: c.is_active ? '#4a7a4a' : '#8a4a4a' }}>
                      {c.is_active ? 'Active' : 'Voided'}
                    </span>
                  </td>
                  <td style={{ padding: '10px 12px' }}>
                    {c.is_active && (
                      <button style={{ background: 'none', border: '1px solid #D4C5B0', borderRadius: 6, padding: '4px 10px', fontSize: 12, cursor: 'pointer', color: '#8A7060' }}
                        onClick={() => voidCard(c.id)}>Void</button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

function AdminPanel({ categories, setCategories, allAddons, setAllAddons, staff, setStaff, settings, setSettings, adminTab, setAdminTab, onLogout }) {
  const catProps = { categories, setCategories, allAddons, setAllAddons, staff, setStaff }
  const navItems = [
    ['dashboard', '⌂  Dashboard'],
    ['calendar', '◫  Calendar'],
    ['appointments', '◷  Appointments'],
    ['clients', '◯  Clients'],
    ['invoices', '⊘  Invoices'],
    ['giftcards', '❖  Gift cards'],
    ['endofday', '✓  End of day'],
    ['reports', '▤  Reports'],
    ['-', 'Setup'],
    ['services', '✦  Services'],
    ['addons', '+  Add-ons'],
    ['staff', '◈  Staff'],
    ['daysoff', '☾  Days off'],
    ['settings', '⚙  Settings'],
  ]
  return (
    <div style={S.adminPage}>
      <aside style={S.adminSidebar}>
        <div style={S.adminLogo}>Vihara<br /><span style={{ fontWeight: 400, fontSize: 13 }}>Admin</span></div>
        {navItems.map(([key, label]) => key === '-' ? (
          <div key={label} style={{ fontSize: 11, letterSpacing: 1.5, textTransform: 'uppercase', color: 'rgba(255,255,255,0.4)', margin: '14px 0 4px 14px' }}>{label}</div>
        ) : (
          <button key={key} style={{...S.adminNavBtn, ...(adminTab === key ? S.adminNavActive : {})}} onClick={() => setAdminTab(key)}>
            {label}
          </button>
        ))}
        <div style={{ marginTop: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
          <a href="/" style={S.adminBack}>← Back to booking</a>
          <button style={{ background: 'none', border: 'none', color: 'rgba(255,255,255,0.3)', fontSize: 12, cursor: 'pointer', textAlign: 'left', padding: '4px 0' }} onClick={onLogout}>Log out</button>
        </div>
      </aside>
      <main style={S.adminMain}>
        {adminTab === 'dashboard'     && <AdminDashboard staff={staff} />}
        {adminTab === 'calendar'      && <AdminCalendar staff={staff} categories={categories} allAddons={allAddons} />}
        {adminTab === 'appointments'  && <AdminAppointments staff={staff} />}
        {adminTab === 'clients'       && <AdminClients />}
        {adminTab === 'invoices'      && <AdminInvoices />}
        {adminTab === 'services'      && <AdminServices {...catProps} />}
        {adminTab === 'addons'        && <AdminAddons {...catProps} />}
        {adminTab === 'staff'         && <AdminStaff {...catProps} />}
        {adminTab === 'settings'      && <AdminSettings settings={settings} setSettings={setSettings} />}
        {adminTab === 'daysoff'       && <AdminDaysOff staff={staff} />}
        {adminTab === 'giftcards'     && <AdminGiftCards />}
        {adminTab === 'reports'       && <AdminReports staff={staff} />}
        {adminTab === 'endofday'      && <AdminEndOfDay staff={staff} />}
      </main>
    </div>
  )
}

// The other guest(s) of a couples booking: same start time and location, linked by the
// "Couples partner of booking VHxxxxxx" note, or (for imported bookings) both marked as couples
const COUPLES_RE = /Couples/i
function couplesGroup(appt, dayAppts) {
  if (!appt || isBusy(appt)) return [appt]
  const ref = (a) => `VH${a.id.slice(-6).toUpperCase()}`
  const text = (a) => `${a.notes || ''} ${a.staff_notes || ''}`
  const same = dayAppts.filter(a => a.id !== appt.id && !isBusy(a) && a.start_time === appt.start_time && a.location_id === appt.location_id)
  const linked = same.filter(a => text(a).includes(ref(appt)) || text(appt).includes(ref(a)))
  const mates = linked.length ? linked : (COUPLES_RE.test(text(appt)) ? same.filter(a => COUPLES_RE.test(text(a))) : [])
  return [appt, ...mates]
}

// ── Month picker (jump to any day) ───────────────────────────────────────────
function MonthPicker({ value, onPick }) {
  const [month, setMonth] = useState(() => new Date(value.getFullYear(), value.getMonth(), 1))
  const today = new Date()
  const same = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
  const lead = (month.getDay() + 6) % 7   // weeks start on Monday
  const days = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate()
  const cells = [...Array(lead).fill(null), ...Array.from({ length: days }, (_, i) => new Date(month.getFullYear(), month.getMonth(), i + 1))]
  const shift = (n) => setMonth(m => new Date(m.getFullYear(), m.getMonth() + n, 1))
  const nav = { border: `1px solid ${BORDER}`, background: WHITE, borderRadius: 6, width: 30, height: 30, cursor: 'pointer', color: WALNUT, fontSize: 15 }
  return (
    <div style={{ position: 'absolute', top: '100%', left: 0, marginTop: 6, zIndex: 50, width: 290, background: WHITE, border: `1px solid ${BORDER}`, borderRadius: 12, boxShadow: '0 10px 30px rgba(0,0,0,0.15)', padding: 14 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
        <button style={nav} onClick={() => shift(-1)}>‹</button>
        <span style={{ fontWeight: 700, color: WALNUT, fontSize: 15 }}>{month.toLocaleDateString('en-AU', { month: 'long', year: 'numeric' })}</span>
        <button style={nav} onClick={() => shift(1)}>›</button>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: 2, textAlign: 'center' }}>
        {['M', 'T', 'W', 'T', 'F', 'S', 'S'].map((d, i) => <div key={i} style={{ fontSize: 11, color: SAGE, padding: '4px 0' }}>{d}</div>)}
        {cells.map((d, i) => d ? (
          <button key={i} onClick={() => onPick(d)}
            style={{ height: 34, borderRadius: 8, cursor: 'pointer', fontSize: 13, fontFamily: 'inherit',
              border: same(d, today) ? `1.5px solid ${GOLD}` : '1px solid transparent',
              background: same(d, value) ? WALNUT : 'transparent', color: same(d, value) ? WHITE : WALNUT, fontWeight: same(d, value) ? 700 : 400 }}>
            {d.getDate()}
          </button>
        ) : <div key={i} />)}
      </div>
      <button onClick={() => onPick(new Date())} style={{ width: '100%', marginTop: 10, padding: '8px 0', borderRadius: 8, border: `1px solid ${BORDER}`, background: CREAM, color: WALNUT, cursor: 'pointer', fontSize: 13, fontFamily: 'inherit' }}>Go to today</button>
    </div>
  )
}

// ── Admin Calendar (Timely-style) ─────────────────────────────────────────────
const BUSY_TAG = '[Busy time]'
const isBusy = (a) => !a.client_id && (a.staff_notes || '').startsWith(BUSY_TAG)

function AdminCalendar({ staff: allStaff, categories, allAddons }) {
  const allServices = categories?.flatMap(c => c.services.filter(s => !s.couples)) || []
  const [viewDate, setViewDate] = useState(new Date())
  const [allAppts, setAppts] = useState([])
  const [loading, setLoading] = useState(false)
  const [modal, setModal] = useState(null)       // { date, hour, minute, staffId }
  const [selectedAppt, setSelectedAppt] = useState(null)
  const [slotMenu, setSlotMenu] = useState(null)     // { date, hour, minute, staffId, x, y }
  const [busyModal, setBusyModal] = useState(null)   // { date, hour, minute, staffId } or { appt }
  const [pickerOpen, setPickerOpen] = useState(false)
  const [saleOpen, setSaleOpen] = useState(false)     // walk-in sale: gift voucher or product, no booking
  const [calLoc, setCalLocState] = useState(() => { try { return localStorage.getItem('vihara-cal-loc') || LOCATIONS[0].id } catch { return LOCATIONS[0].id } })
  const setCalLoc = (id) => { setCalLocState(id); try { localStorage.setItem('vihara-cal-loc', id) } catch {} }
  // Reschedule: the appointment sits in the holding area until it's dropped on a new time
  const [holding, setHolding] = useState(null)        // the appointment being moved
  const [pendingMove, setPendingMove] = useState(null) // { staffId, hour, minute }
  const [moving, setMoving] = useState(false)
  const [moveErr, setMoveErr] = useState('')
  const [dragOver, setDragOver] = useState(null)       // staff id of the column being dragged over

  const START_H = 8
  const END_H = 20
  // Zoom: 'day' fits the whole day on screen, 'medium' and 'large' are taller
  const [zoom, setZoomState] = useState(() => { try { return localStorage.getItem('vihara-cal-zoom') || 'day' } catch { return 'day' } })
  const setZoom = (z) => { setZoomState(z); try { localStorage.setItem('vihara-cal-zoom', z) } catch {} }
  const [winH, setWinH] = useState(typeof window !== 'undefined' ? window.innerHeight : 900)
  useEffect(() => {
    const onResize = () => setWinH(window.innerHeight)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  const slots = (END_H - START_H) * 4
  const SLOT_H = zoom === 'large' ? 48 : zoom === 'medium' ? 28 : Math.max(10, Math.floor((winH - 230) / slots))   // px per 15-min block
  const HOUR_H = SLOT_H * 4
  const compact = zoom === 'day'
  const hours = Array.from({ length: END_H - START_H }, (_, i) => START_H + i)

  const dateStr = viewDate.toLocaleDateString('en-CA')
  // Only this location's bookings, and the therapists working here today (or with bookings here)
  const appts = allAppts.filter(a => a.location_id === calLoc)
  const rosteredHere = allStaff.filter(s => isRostered(s.id, calLoc, dateStr) || appts.some(a => a.staff_id === s.id))
  const staff = rosteredHere.length ? rosteredHere : allStaff.filter(s => worksAt(s.id, calLoc))
  const nobodyRostered = rosteredHere.length === 0

  const fetchAppts = () => {
    if (!supabase) return
    setLoading(true)
    const dayStart = new Date(`${dateStr}T00:00:00${melOffset(dateStr)}`).toISOString()
    const dayEnd   = new Date(`${dateStr}T23:59:59${melOffset(dateStr)}`).toISOString()
    const cols = 'id, staff_id, location_id, start_time, end_time, duration_mins, total_price, deposit_paid, status, notes, staff_notes, booked_online, client_id, clients(first_name, last_name, email, phone), appointment_services(service_name, duration_mins, price, sort_order)'
    ;(async () => {
      let { data, error } = await supabase.from('appointments').select(cols + ', consult_token').gte('start_time', dayStart).lte('start_time', dayEnd)
      if (error) ({ data } = await supabase.from('appointments').select(cols).gte('start_time', dayStart).lte('start_time', dayEnd))
      const list = data || []
      // Which bookings have their consultation form done
      const ids = list.map(a => a.id)
      let doneIds = new Set()
      if (ids.length) {
        const { data: resp } = await supabase.from('consult_responses').select('appointment_id').in('appointment_id', ids)
        doneIds = new Set((resp || []).map(r => r.appointment_id))
      }
      setAppts(list.map(a => ({ ...a, consult_done: doneIds.has(a.id) })))
      setLoading(false)
    })()
  }

  useEffect(() => { fetchAppts() }, [dateStr])

  const apptTop = (a) => {
    const s = new Date(a.start_time)
    return Math.max(0, ((s.getHours() - START_H) * 60 + s.getMinutes()) / 15 * SLOT_H)
  }
  const apptHeight = (a) => Math.max((a.duration_mins || 60) / 15 * SLOT_H - 2, compact ? 14 : 24)

  const STAFF_COLORS = ['#E8D5F5', '#D5E8F5', '#D5F5E8', '#F5F5D5']
  const STAFF_BORDER = ['#C9A8E8', '#A8C9E8', '#A8E8C9', '#E8E8A8']

  return (
    <div>
      {/* Toolbar */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 20, flexWrap: 'wrap' }}>
        <button style={S.calNavBtn} title="Back a week" onClick={() => setViewDate(d => { const n=new Date(d); n.setDate(d.getDate()-7); return n })}>«</button>
        <button style={S.calNavBtn} title="Back a day" onClick={() => setViewDate(d => { const n=new Date(d); n.setDate(d.getDate()-1); return n })}>‹</button>
        <button style={{ ...S.calNavBtn, padding: '6px 14px', fontSize: 12 }} onClick={() => { setViewDate(new Date()); setPickerOpen(o => !o) }}>Today 📅</button>
        <button style={S.calNavBtn} title="Forward a day" onClick={() => setViewDate(d => { const n=new Date(d); n.setDate(d.getDate()+1); return n })}>›</button>
        <button style={S.calNavBtn} title="Forward a week" onClick={() => setViewDate(d => { const n=new Date(d); n.setDate(d.getDate()+7); return n })}>»</button>
        <div style={{ position: 'relative' }}>
          <button onClick={() => setPickerOpen(o => !o)}
            style={{ fontSize: 16, fontWeight: 700, color: WALNUT, background: 'none', border: 'none', cursor: 'pointer', fontFamily: 'inherit', padding: '4px 6px' }}>
            {viewDate.toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })} ▾
          </button>
          {pickerOpen && (
            <>
              <div style={{ position: 'fixed', inset: 0, zIndex: 40 }} onClick={() => setPickerOpen(false)} />
              <MonthPicker value={viewDate} onPick={(d) => { setViewDate(d); setPickerOpen(false) }} />
            </>
          )}
        </div>
        {loading && <span style={{ fontSize: 12, color: SAGE }}>Loading…</span>}
        <div style={{ display: 'flex', border: `1px solid ${BORDER}`, borderRadius: 8, overflow: 'hidden', marginLeft: 'auto' }}>
          {LOCATIONS.map(l => (
            <button key={l.id} onClick={() => setCalLoc(l.id)}
              style={{ padding: '6px 14px', fontSize: 13, fontWeight: 700, border: 'none', cursor: 'pointer', fontFamily: 'inherit',
                background: calLoc === l.id ? WALNUT : WHITE, color: calLoc === l.id ? WHITE : WALNUT }}>{l.name}</button>
          ))}
        </div>
        <div style={{ display: 'flex', border: `1px solid ${BORDER}`, borderRadius: 8, overflow: 'hidden' }}>
          {[['day', 'Whole day'], ['medium', 'Medium'], ['large', 'Large']].map(([z, label]) => (
            <button key={z} onClick={() => setZoom(z)}
              style={{ padding: '6px 12px', fontSize: 12, border: 'none', cursor: 'pointer', fontFamily: 'inherit',
                background: zoom === z ? WALNUT : WHITE, color: zoom === z ? WHITE : WALNUT }}>{label}</button>
          ))}
        </div>
        <button style={{ ...S.ghostBtn, padding: '8px 16px', fontSize: 13 }} onClick={() => setSaleOpen(true)}>+ New sale</button>
        <button style={{ ...S.primaryBtn, padding: '8px 18px', fontSize: 13 }}
          onClick={() => setModal({ date: viewDate, hour: 10, minute: 0, staffId: staff[0]?.id })}>
          + New appointment
        </button>
      </div>

      {/* Reschedule holding area */}
      {holding && (() => {
        const hc = holding.clients
        const hName = hc ? `${hc.first_name} ${hc.last_name || ''}`.trim() : 'Guest'
        const hSvc = (holding.appointment_services || []).slice().sort((x, y) => (x.sort_order || 0) - (y.sort_order || 0))
        const hMins = Math.round((new Date(holding.end_time) - new Date(holding.start_time)) / 60000) || holding.duration_mins || 60
        const hFrom = new Date(holding.start_time)
        const couples = /Couples/i.test(`${holding.notes || ''} ${holding.staff_notes || ''}`)
        let confirm = null
        if (pendingMove) {
          const who = staff.find(x => x.id === pendingMove.staffId)
          const startMin = pendingMove.hour * 60 + pendingMove.minute
          const clash = appts.some(a => a.id !== holding.id && a.staff_id === pendingMove.staffId && !['cancelled', 'no_show'].includes(a.status) && (() => {
            const as = new Date(a.start_time), ae = new Date(a.end_time)
            const s0 = as.getHours() * 60 + as.getMinutes(), e0 = ae.getHours() * 60 + ae.getMinutes()
            return startMin < e0 && startMin + hMins > s0
          })())
          const rostered = isRostered(pendingMove.staffId, calLoc, dateStr)
          confirm = { who, clash, rostered, label: `${viewDate.toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short' })} at ${fmtTime(pendingMove.hour, pendingMove.minute)} with ${who?.name || 'staff'}` }
        }
        return (
          <div style={{ background: CREAM, border: `1.5px dashed ${GOLD}`, borderRadius: 10, padding: '12px 14px', marginBottom: 14 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <div draggable
                onDragStart={e => { e.dataTransfer.setData('text/plain', holding.id); e.dataTransfer.effectAllowed = 'move' }}
                onDragEnd={() => setDragOver(null)}
                style={{ cursor: 'grab', background: WHITE, border: `1.5px solid ${WALNUT}`, borderRadius: 8, padding: '8px 12px', minWidth: 200, boxShadow: '0 3px 10px rgba(0,0,0,0.12)' }}>
                <div style={{ fontWeight: 700, color: WALNUT, fontSize: 14 }}>⠿ {hName}</div>
                <div style={{ fontSize: 12, color: SAGE }}>{hSvc.map(x => x.service_name.replace('Add-on: ', '+ ')).join(', ') || 'Appointment'} · {hMins} min</div>
                <div style={{ fontSize: 11, color: SAGE }}>Was {hFrom.toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short' })} {fmtTime(hFrom.getHours(), hFrom.getMinutes())}</div>
              </div>
              <div style={{ flex: 1, minWidth: 220, fontSize: 13, color: WALNUT, lineHeight: 1.5 }}>
                <b>Rescheduling.</b> Go to the new day (use the arrows or the date ▾), then <b>drag this card</b> onto the new time and therapist. On an iPad you can just <b>tap the new time</b>.
                {couples && <div style={{ color: '#a0522d', marginTop: 4 }}>This is a couples booking. Remember to move the other guest too.</div>}
              </div>
              <button style={S.adminSmBtn} onClick={() => { setHolding(null); setPendingMove(null); setMoveErr('') }}>Cancel reschedule</button>
            </div>
            {confirm && (
              <div style={{ marginTop: 12, paddingTop: 12, borderTop: `1px solid ${BORDER}`, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <div style={{ flex: 1, minWidth: 220, fontSize: 14, color: WALNUT }}>
                  Move to <b>{confirm.label}</b>?
                  {confirm.clash && <div style={{ color: '#c0392b', fontSize: 13 }}>⚠ This overlaps another booking for {confirm.who?.name}.</div>}
                  {!confirm.rostered && <div style={{ color: '#c0392b', fontSize: 13 }}>⚠ {confirm.who?.name} isn't rostered on this day.</div>}
                  {moveErr && <div style={{ color: '#c0392b', fontSize: 13 }}>{moveErr}</div>}
                </div>
                <button style={S.ghostBtn} onClick={() => setPendingMove(null)} disabled={moving}>Choose again</button>
                <button style={{ ...S.primaryBtn, padding: '10px 20px' }} disabled={moving} onClick={async () => {
                  setMoving(true); setMoveErr('')
                  try {
                    const startISO = new Date(`${dateStr}T${String(pendingMove.hour).padStart(2, '0')}:${String(pendingMove.minute).padStart(2, '0')}:00${melOffset(dateStr)}`).toISOString()
                    const endISO = new Date(new Date(startISO).getTime() + hMins * 60000).toISOString()
                    const loc = calLoc
                    const { error } = await supabase.from('appointments').update({ start_time: startISO, end_time: endISO, staff_id: pendingMove.staffId, location_id: loc }).eq('id', holding.id)
                    if (error) throw error
                    setHolding(null); setPendingMove(null); fetchAppts()
                  } catch (e) { setMoveErr(`Couldn't move it: ${e?.message || 'unknown error'}`) }
                  finally { setMoving(false) }
                }}>{moving ? 'Moving…' : 'Move here'}</button>
              </div>
            )}
          </div>
        )
      })()}

      {nobodyRostered && (
        <div style={{ fontSize: 13, color: SAGE, margin: '-8px 0 12px' }}>
          {LOCATIONS.find(l => l.id === calLoc)?.name} isn't open or has no one rostered on this day{isClosed(dateStr) ? ' (closed period)' : ''}. Showing everyone who works here.
        </div>
      )}

      {/* Calendar */}
      <div style={{ background: WHITE, borderRadius: 10, border: `1px solid ${BORDER}`, overflowX: 'auto' }}>
        {/* Staff header */}
        <div style={{ display: 'grid', gridTemplateColumns: `${compact ? 48 : 64}px repeat(${staff.length}, minmax(${compact ? 90 : 160}px, 1fr))`, borderBottom: `2px solid ${BORDER}`, position: 'sticky', top: 0, background: WHITE, zIndex: 10 }}>
          <div style={{ borderRight: `1px solid ${BORDER}` }} />
          {staff.map((s, i) => (
            <div key={s.id} style={{ padding: compact ? '6px 6px' : '14px 16px', fontSize: compact ? 13 : 14, fontWeight: 700, color: WALNUT, borderLeft: `1px solid ${BORDER}`, textAlign: 'center', background: STAFF_COLORS[i % STAFF_COLORS.length] + '88' }}>
              {s.name}
              <div style={{ fontSize: 11, fontWeight: 400, color: SAGE, marginTop: 2 }}>{s.role?.split('&')[0]?.trim()}</div>
            </div>
          ))}
        </div>

        {/* Time + columns */}
        <div style={{ display: 'grid', gridTemplateColumns: `${compact ? 48 : 64}px repeat(${staff.length}, minmax(${compact ? 90 : 160}px, 1fr))`, maxHeight: compact ? 'none' : '75vh', overflowY: compact ? 'visible' : 'auto' }}>
          {/* Time gutter */}
          <div style={{ borderRight: `1px solid ${BORDER}` }}>
            {hours.map(h => (
              <div key={h} style={{ height: HOUR_H, borderBottom: `1px solid ${BORDER}`, paddingTop: 4, paddingRight: 8, textAlign: 'right', fontSize: 11, color: SAGE, boxSizing: 'border-box' }}>
                {h === 12 ? '12pm' : h > 12 ? `${h-12}pm` : `${h}am`}
              </div>
            ))}
          </div>

          {/* Staff columns */}
          {staff.map((s, colIdx) => (
            <div key={s.id} style={{ borderLeft: `1px solid ${BORDER}`, position: 'relative', background: holding && dragOver === s.id ? '#F5EDE0' : 'transparent' }}
              onDragOver={holding ? (e => { e.preventDefault(); if (dragOver !== s.id) setDragOver(s.id) }) : undefined}
              onDragLeave={holding ? (e => { if (!e.currentTarget.contains(e.relatedTarget)) setDragOver(null) }) : undefined}
              onDrop={holding ? (e => {
                e.preventDefault(); setDragOver(null)
                const y = e.clientY - e.currentTarget.getBoundingClientRect().top
                const mins = Math.max(0, Math.min((END_H - START_H) * 60 - 15, Math.round(y / SLOT_H) * 15))
                setPendingMove({ staffId: s.id, hour: START_H + Math.floor(mins / 60), minute: mins % 60 }); setMoveErr('')
              }) : undefined}>
              {/* Hour rows with click zones */}
              {hours.map(h => (
                <div key={h} style={{ height: HOUR_H, borderBottom: `1px solid ${BORDER}`, position: 'relative' }}>
                  {[0, 15, 30, 45].map(m => (
                    <div key={m}
                      onClick={(e) => holding ? (setPendingMove({ staffId: s.id, hour: h, minute: m }), setMoveErr('')) : setSlotMenu({ date: viewDate, hour: h, minute: m, staffId: s.id, x: e.clientX, y: e.clientY })}
                      style={{ position: 'absolute', top: (m/15)*SLOT_H, left: 0, right: 0, height: SLOT_H, borderTop: m > 0 ? `1px dashed #EEE` : 'none', cursor: 'pointer', transition: 'background 0.1s' }}
                      onMouseEnter={e => e.currentTarget.style.background = '#F5F0E8'}
                      onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
                    />
                  ))}
                </div>
              ))}
              {/* Busy times (breaks, lunch, admin) */}
              {appts.filter(a => a.staff_id === s.id && isBusy(a)).map(a => (
                <div key={a.id} onClick={() => setBusyModal({ appt: a })}
                  style={{ position: 'absolute', top: apptTop(a), left: 4, right: 4, height: apptHeight(a), borderRadius: 7, padding: '5px 8px', cursor: 'pointer', boxSizing: 'border-box',
                    background: 'repeating-linear-gradient(135deg, #EFEAE3, #EFEAE3 6px, #F7F3EE 6px, #F7F3EE 12px)', border: `1px solid ${BORDER}`, zIndex: 2 }}>
                  <div style={{ fontSize: 12, fontWeight: 700, color: SAGE }}>{a.notes || 'Busy'}</div>
                  {apptHeight(a) > 38 && <div style={{ fontSize: 11, color: SAGE }}>{fmtTime(new Date(a.start_time).getHours(), new Date(a.start_time).getMinutes())} – {fmtTime(new Date(a.end_time).getHours(), new Date(a.end_time).getMinutes())}</div>}
                </div>
              ))}
              {/* 15-minute reset time after each treatment, shown lightly */}
              {appts.filter(a => a.staff_id === s.id && !isBusy(a) && a.status !== 'cancelled' && a.status !== 'no_show').map(a => (
                <div key={a.id + '-reset'} style={{ position: 'absolute', top: apptTop(a) + apptHeight(a) + 3, left: 4, right: 4, height: Math.max(SLOT_H - 3, 8),
                  background: STAFF_COLORS[colIdx % STAFF_COLORS.length] + '55', borderRadius: 7, pointerEvents: 'none', zIndex: 1 }} />
              ))}
              {/* Appointment blocks */}
              {appts.filter(a => a.staff_id === s.id && !isBusy(a)).map(a => {
                const top = apptTop(a)
                const height = apptHeight(a)
                const svcRows = (a.appointment_services || []).slice().sort((x, y) => (x.sort_order || 0) - (y.sort_order || 0))
                const svc = svcRows.find(x => !x.service_name?.startsWith('Add-on: ')) || svcRows[0]
                const addons = svcRows.filter(x => x.service_name?.startsWith('Add-on: ')).map(x => x.service_name.replace('Add-on: ', ''))
                const client = a.clients
                const isCancelled = a.status === 'cancelled' || a.status === 'no_show'
                const isDone = a.status === 'completed'
                return (
                  <div key={a.id} onClick={() => setSelectedAppt(a)}
                    style={{ position: 'absolute', top, left: 3, right: 3, height, background: isCancelled ? '#F5F5F5' : isDone ? '#E7E4E0' : STAFF_COLORS[colIdx % STAFF_COLORS.length], borderRadius: 7, padding: compact ? '2px 6px' : '5px 8px', cursor: 'pointer', overflow: 'hidden', border: `1.5px solid ${isCancelled ? BORDER : isDone ? '#CFC9C2' : STAFF_BORDER[colIdx % STAFF_BORDER.length]}`, zIndex: 2, boxSizing: 'border-box', opacity: holding?.id === a.id ? 0.3 : isCancelled ? 0.5 : 1, outline: holding?.id === a.id ? `2px dashed ${GOLD}` : 'none' }}>
                    <div style={{ fontSize: 12, fontWeight: 700, color: WALNUT, lineHeight: 1.2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {isDone && <span style={{ color: '#6B8F71', marginRight: 4 }} title="Completed">✓</span>}
                      {client ? `${client.first_name} ${client.last_name || ''}` : /Couples partner/.test(`${a.notes || ''} ${a.staff_notes || ''}`) ? 'Guest 2 — add details' : 'Guest'}
                      <span style={{ fontWeight: 400, color: SAGE, marginLeft: 6 }} title={[a.booked_online ? 'Booked online' : '', Number(a.deposit_paid) > 0 ? 'Deposit paid' : '', a.consult_done ? 'Consultation form done' : '', (a.staff_notes || '').includes('CHECK:') ? 'Needs checking' : ''].filter(Boolean).join(' · ')}>
                        {a.booked_online ? '☁' : ''}{Number(a.deposit_paid) > 0 ? ' $' : ''}{a.consult_done ? ' 📋' : ''}{(a.staff_notes || '').includes('CHECK:') ? ' ⚠' : ''}
                      </span>
                    </div>
                    {height > (compact ? 30 : 38) && <div style={{ fontSize: 11, color: '#555', marginTop: compact ? 0 : 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{svc?.service_name}</div>}
                    {addons.length > 0 && (
                      <div title={'Add-ons: ' + addons.join(', ')} style={{ display: 'inline-block', maxWidth: '100%', marginTop: 2, padding: '0 6px', borderRadius: 6, background: WALNUT, color: WHITE, fontSize: 10, fontWeight: 700, lineHeight: '15px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', boxSizing: 'border-box' }}>
                        + {addons.join(' + ')}
                      </div>
                    )}
                    {height > 58 && <div style={{ fontSize: 11, color: GOLD, fontWeight: 600, marginTop: 2 }}>${a.total_price}</div>}
                  </div>
                )
              })}
            </div>
          ))}
        </div>
      </div>

      {slotMenu && (
        <div style={{ position: 'fixed', inset: 0, zIndex: 900 }} onClick={() => setSlotMenu(null)}>
          <div style={{ position: 'fixed', left: Math.min(slotMenu.x, window.innerWidth - 220), top: Math.min(slotMenu.y, window.innerHeight - 140), width: 200,
            background: WHITE, border: `1px solid ${BORDER}`, borderRadius: 10, boxShadow: '0 8px 30px rgba(0,0,0,0.15)', overflow: 'hidden' }}
            onClick={e => e.stopPropagation()}>
            <div style={{ padding: '10px 14px', fontSize: 13, fontWeight: 700, color: WALNUT, borderBottom: `1px solid ${BORDER}` }}>
              {fmtTime(slotMenu.hour, slotMenu.minute)}, {slotMenu.date.toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short' })}
              <div style={{ fontWeight: 400, color: SAGE, fontSize: 12 }}>{staff.find(x => x.id === slotMenu.staffId)?.name}</div>
            </div>
            {[['Add appointment', () => { setModal(slotMenu); setSlotMenu(null) }], ['Add busy time', () => { setBusyModal(slotMenu); setSlotMenu(null) }]].map(([label, fn]) => (
              <button key={label} onClick={fn} style={{ display: 'block', width: '100%', textAlign: 'left', padding: '11px 14px', background: 'none', border: 'none', fontSize: 14, color: WALNUT, cursor: 'pointer' }}
                onMouseEnter={e => e.currentTarget.style.background = CREAM} onMouseLeave={e => e.currentTarget.style.background = 'none'}>{label}</button>
            ))}
          </div>
        </div>
      )}
      {busyModal && (
        <BusyTimeModal {...busyModal} staff={staff} locationId={calLoc}
          onClose={() => setBusyModal(null)}
          onSaved={() => { setBusyModal(null); fetchAppts() }}
        />
      )}
      {modal && (
        <AddAppointmentModal
          date={modal.date} hour={modal.hour} minute={modal.minute}
          preStaffId={modal.staffId} staff={staff} allServices={allServices} allAddons={allAddons || []} locationId={calLoc}
          prefill={modal.prefill}
          onClose={() => setModal(null)}
          onSaved={() => { setModal(null); fetchAppts() }}
        />
      )}
      {saleOpen && <CheckoutModal appts={[]} locationId={calLoc} onBack={() => setSaleOpen(false)} onDone={() => setSaleOpen(false)} />}
      {selectedAppt && (
        <ApptDetailModal appt={selectedAppt} group={couplesGroup(selectedAppt, appts)} staff={staff} allServices={allServices}
          onClose={() => setSelectedAppt(null)}
          onStatusChange={() => { setSelectedAppt(null); fetchAppts() }}
          onBookNext={(c) => { setSelectedAppt(null); setModal({ date: viewDate, hour: 10, minute: 0, staffId: selectedAppt.staff_id, prefill: c }) }}
          onReschedule={(a) => { setSelectedAppt(null); setHolding(a); setPendingMove(null); setMoveErr('') }}
        />
      )}
    </div>
  )
}


// ── Busy time (breaks, lunch, admin) ─────────────────────────────────────────
// Saved as an appointment with no client, so online booking can't use that time.
function BusyTimeModal({ appt, date, hour, minute, staffId, staff, locationId, onClose, onSaved }) {
  const editing = !!appt
  const start0 = editing ? new Date(appt.start_time) : null
  const [label, setLabel] = useState(editing ? (appt.notes || 'Break') : 'Lunch')
  const [who, setWho] = useState(editing ? appt.staff_id : staffId)
  const [h, setH] = useState(editing ? start0.getHours() : hour)
  const [m, setM] = useState(editing ? start0.getMinutes() : minute)
  const [mins, setMins] = useState(editing ? appt.duration_mins : 30)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const dayStr = (editing ? start0 : date).toLocaleDateString('en-CA')

  const times = []
  for (let hh = 8; hh <= 20; hh++) for (const mm of [0, 15, 30, 45]) times.push([hh, mm])

  const save = async () => {
    setBusy(true); setErr('')
    const startISO = new Date(`${dayStr}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00${melOffset(dayStr)}`).toISOString()
    const endISO = new Date(new Date(startISO).getTime() + mins * 60000).toISOString()
    const loc = editing ? appt.location_id : (locationId || LOCATIONS.find(l => isRostered(who, l.id, dayStr))?.id || LOCATIONS[0].id)
    const row = { staff_id: who, location_id: loc, start_time: startISO, end_time: endISO, duration_mins: mins,
      notes: label.trim() || 'Busy', staff_notes: BUSY_TAG, status: 'confirmed', total_price: 0, deposit_paid: 0, booked_online: false, client_id: null }
    const { error } = editing
      ? await supabase.from('appointments').update(row).eq('id', appt.id)
      : await supabase.from('appointments').insert(row)
    setBusy(false)
    if (error) { setErr('Could not save — please try again.'); return }
    onSaved()
  }
  const remove = async () => {
    setBusy(true)
    const { error } = await supabase.from('appointments').delete().eq('id', appt.id)
    setBusy(false)
    if (error) { setErr('Could not remove — please try again.'); return }
    onSaved()
  }

  return (
    <div style={S.modalOverlay}>
      <div style={{ ...S.modal, maxWidth: 420 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 18 }}>
          <h3 style={{ margin: 0, fontSize: 18, fontWeight: 700, color: WALNUT }}>{editing ? 'Busy time' : 'Add busy time'}</h3>
          <button style={S.modalClose} onClick={onClose}>✕</button>
        </div>
        <div style={{ fontSize: 13, color: SAGE, marginBottom: 14 }}>
          {new Date(`${dayStr}T12:00:00`).toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long' })} — clients can't book this time online.
        </div>
        <label style={{ fontSize: 13, color: SAGE }}>What for</label>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', margin: '6px 0 10px' }}>
          {['Lunch', 'Break', 'Admin', 'Training', 'Personal'].map(x => (
            <button key={x} onClick={() => setLabel(x)} style={{ ...S.adminSmBtn, padding: '5px 12px', background: label === x ? WALNUT : 'none', color: label === x ? WHITE : WALNUT }}>{x}</button>
          ))}
        </div>
        <input style={{ ...S.input, marginBottom: 14 }} value={label} onChange={e => setLabel(e.target.value)} placeholder="Or type a reason" />
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10, marginBottom: 14 }}>
          <div>
            <label style={{ fontSize: 13, color: SAGE }}>Who</label>
            <select style={S.input} value={who} onChange={e => setWho(e.target.value)}>
              {staff.map(x => <option key={x.id} value={x.id}>{x.name}</option>)}
            </select>
          </div>
          <div>
            <label style={{ fontSize: 13, color: SAGE }}>From</label>
            <select style={S.input} value={`${h}:${m}`} onChange={e => { const [a, b] = e.target.value.split(':'); setH(+a); setM(+b) }}>
              {times.map(([hh, mm]) => <option key={`${hh}:${mm}`} value={`${hh}:${mm}`}>{fmtTime(hh, mm)}</option>)}
            </select>
          </div>
          <div>
            <label style={{ fontSize: 13, color: SAGE }}>For</label>
            <select style={S.input} value={mins} onChange={e => setMins(+e.target.value)}>
              {[15, 30, 45, 60, 90, 120, 180, 240, 480].map(x => <option key={x} value={x}>{x < 60 ? `${x} min` : `${x / 60} hr${x > 60 ? 's' : ''}`}</option>)}
            </select>
          </div>
        </div>
        {err && <div style={{ color: '#c0392b', fontSize: 13, marginBottom: 10 }}>{err}</div>}
        <div style={{ display: 'flex', gap: 10 }}>
          {editing && <button style={{ ...S.ghostBtn, flex: 1, color: '#c0392b', borderColor: '#c0392b' }} onClick={remove} disabled={busy}>Remove</button>}
          <button style={{ ...S.primaryBtn, flex: 2 }} onClick={save} disabled={busy}>{busy ? 'Saving…' : 'Save'}</button>
        </div>
      </div>
    </div>
  )
}

// ── Add Appointment Modal ─────────────────────────────────────────────────────
function AddAppointmentModal({ date, hour, minute, preStaffId, staff, allServices, allAddons, prefill, locationId, onClose, onSaved }) {
  const loc = locationId || LOCATIONS[0].id
  const dateStr = date.toLocaleDateString('en-CA')
  // Client: pick an existing client, or type a new one
  const [client, setClient] = useState(prefill?.id ? { id: prefill.id, first_name: prefill.first_name, last_name: prefill.last_name, email: prefill.email, phone: prefill.phone } : null)
  const [isNew, setIsNew] = useState(!prefill?.id && !!prefill)
  const [search, setSearch] = useState('')
  const [results, setResults] = useState([])
  const [firstName, setFirstName] = useState(prefill && !prefill.id ? prefill.first_name || '' : '')
  const [lastName,  setLastName]  = useState(prefill && !prefill.id ? prefill.last_name || '' : '')
  const [email,     setEmail]     = useState(prefill && !prefill.id ? prefill.email || '' : '')
  const [mobile,    setMobile]    = useState(prefill && !prefill.id ? prefill.phone || '' : '')
  const [history,   setHistory]   = useState(null)   // { visits, notes }
  // Treatments: one row each, in order; price can be changed per row
  const [lines, setLines] = useState([{ key: 1, type: 'service', id: '', price: '' }])
  const [staffId,   setStaffId]   = useState(preStaffId || staff[0]?.id || '')
  const [startH,    setStartH]    = useState(hour)
  const [startM,    setStartM]    = useState(minute)
  const [status,    setStatus]    = useState('confirmed')
  const [notes,     setNotes]     = useState('')
  const [depOpen,   setDepOpen]   = useState(false)
  const [depAmount, setDepAmount] = useState('')
  const [depMethod, setDepMethod] = useState('card')
  const [loading,   setLoading]   = useState(false)
  const [error,     setError]     = useState('')
  const [warning,   setWarning]   = useState('')     // clash / roster warning; second Save confirms
  const keyRef = useRef(2)

  // Search clients as you type
  useEffect(() => {
    if (!supabase || client || isNew) return
    const words = search.trim().replace(/[%,()]/g, ' ').split(/\s+/).filter(Boolean)
    if (!words.length || search.trim().length < 2) { setResults([]); return }
    const t = setTimeout(async () => {
      let q = supabase.from('clients').select('id, first_name, last_name, email, phone')
      for (const w of words) {
        const digits = w.replace(/\D/g, '')
        const ors = [`first_name.ilike.%${w}%`, `last_name.ilike.%${w}%`, `email.ilike.%${w}%`]
        if (digits.length >= 4) ors.push(`phone.ilike.%${digits.replace(/^61/, '0').split('').join('%')}%`)
        q = q.or(ors.join(','))
      }
      const { data } = await q.order('first_name').limit(8)
      setResults(data || [])
    }, 250)
    return () => clearTimeout(t)
  }, [search, client, isNew])

  // Picked client's history
  useEffect(() => {
    if (!supabase || !client?.id) { setHistory(null); return }
    Promise.all([
      supabase.from('appointments').select('id', { count: 'exact', head: true }).eq('client_id', client.id).neq('status', 'cancelled'),
      supabase.from('clients').select('notes').eq('id', client.id).maybeSingle(),
    ]).then(([{ count }, { data }]) => setHistory({ visits: count || 0, notes: data?.notes || '' }))
  }, [client?.id])

  const services = allServices.filter(s => offeredAt(s, loc))
  const item = (li) => li.type === 'service' ? allServices.find(s => s.id === li.id) : allAddons?.find(a => a.id === li.id)
  const priceOf = (li) => li.price !== '' && li.price != null ? Number(li.price) || 0 : (item(li)?.price || 0)
  const chosen = lines.filter(li => li.id)
  const totalPrice = Math.round(chosen.reduce((t, li) => t + priceOf(li), 0) * 100) / 100
  const totalDuration = chosen.reduce((t, li) => t + (item(li)?.duration || 0), 0)
  const firstSvc = item(chosen.find(li => li.type === 'service') || {})
  const addonChoices = (allAddons || []).filter(a => !firstSvc || !(firstSvc.addons || []).length || firstSvc.addons.includes(a.id))
  const setLine = (key, patch) => setLines(p => p.map(li => li.key === key ? { ...li, ...patch } : li))
  const addLine = (type) => setLines(p => [...p, { key: keyRef.current++, type, id: '', price: '' }])
  const removeLine = (key) => setLines(p => p.filter(li => li.key !== key))
  const deposit = depOpen ? Math.min(Math.max(0, Number(depAmount) || 0), totalPrice) : 0

  const timeOptions = []
  for (let h = 8; h <= 20; h++) for (const m of [0, 15, 30, 45]) timeOptions.push({ h, m, label: fmtTime(h, m) })
  // Each row's time, one after the other
  let cursor = startH * 60 + startM
  const rowTimes = Object.fromEntries(lines.map(li => { const s = cursor; cursor += li.id ? (item(li)?.duration || 0) : 0; return [li.key, [s, cursor]] }))
  const hm = (mins) => fmtTime(Math.floor(mins / 60), mins % 60)

  const save = async () => {
    setError('')
    if (!client && !firstName.trim()) { setError(isNew ? "Please enter the client's first name." : 'Please choose a client, or tap "New client".'); return }
    if (!chosen.some(li => li.type === 'service')) { setError('Please choose at least one treatment.'); return }
    if (email.trim() && !isEmail(email.trim())) { setError('Please check the email address.'); return }
    if (depOpen && !(deposit > 0)) { setError('Please enter the deposit amount, or remove the deposit.'); return }
    const startISO = new Date(`${dateStr}T${String(startH).padStart(2, '0')}:${String(startM).padStart(2, '0')}:00${melOffset(dateStr)}`).toISOString()
    const endISO = new Date(new Date(startISO).getTime() + totalDuration * 60000).toISOString()
    if (!supabase) return
    setLoading(true)
    try {
      // Warn once about clashes or the therapist not being rostered here
      if (!warning) {
        const { data: overlaps } = await supabase.from('appointments').select('id, start_time, end_time, status, client_id, staff_notes')
          .eq('staff_id', staffId).lt('start_time', endISO).gt('end_time', startISO)
        const clash = (overlaps || []).filter(a => !['cancelled', 'no_show'].includes(a.status))
        const who = staff.find(s => s.id === staffId)?.name || 'This therapist'
        const msgs = []
        if (clash.length) msgs.push(`${who} already has ${clash.some(isBusy) ? 'busy time or ' : ''}a booking at this time.`)
        if (!isRostered(staffId, loc, dateStr)) msgs.push(`${who} isn't rostered at ${LOCATIONS.find(l => l.id === loc)?.name} on this day.`)
        if (msgs.length) { setWarning(msgs.join(' ') + ' Tap Save again to book anyway.'); setLoading(false); return }
      }

      let clientId = client?.id || null
      if (!clientId) {
        if (email.trim()) {
          const { data: ex } = await supabase.from('clients').select('id').ilike('email', email.trim()).limit(1).maybeSingle()
          if (ex) clientId = ex.id
        }
        if (!clientId) {
          const { data: nc, error: cErr } = await supabase.from('clients').insert({ first_name: firstName.trim(), last_name: lastName.trim() || null, email: email.trim() || null, phone: mobile.trim() || null }).select('id').single()
          if (cErr) throw cErr
          clientId = nc.id
        }
      }

      const { data: appt, error: aErr } = await supabase.from('appointments').insert({
        location_id: loc, client_id: clientId, staff_id: staffId || null,
        start_time: startISO, end_time: endISO, duration_mins: totalDuration, total_price: totalPrice,
        deposit_paid: deposit, status, notes: notes.trim() || null, booked_online: false,
      }).select('id').single()
      if (aErr) throw aErr

      const rows = chosen.map((li, idx) => {
        const it = item(li)
        return { appointment_id: appt.id, service_name: (li.type === 'addon' ? 'Add-on: ' : '') + it.name, duration_mins: it.duration || 0, price: priceOf(li), sort_order: idx }
      })
      const { error: sErr } = await supabase.from('appointment_services').insert(rows)
      if (sErr) throw sErr
      const { data: inv, error: iErr } = await supabase.from('invoices').insert({
        appointment_id: appt.id, client_id: clientId, subtotal: totalPrice, total: totalPrice, amount_paid: deposit,
        status: deposit >= totalPrice && totalPrice > 0 ? 'paid' : 'unpaid',
      }).select('id').single()
      if (iErr) throw iErr
      if (deposit > 0) {
        const row = { invoice_id: inv.id, amount: deposit, method: depMethod, reference: 'Deposit', location_id: loc }
        let { error: pErr } = await supabase.from('payments').insert(row)
        if (pErr && /location_id/.test(pErr.message)) { delete row.location_id; ({ error: pErr } = await supabase.from('payments').insert(row)) }
        if (pErr) throw pErr
      }
      onSaved(); onClose()
    } catch (e) { setError(`Something went wrong: ${e?.message || 'Unknown error'}`) }
    finally { setLoading(false) }
  }

  const sectionLabel = (t) => <div style={{ fontSize: 12, color: SAGE, textTransform: 'uppercase', letterSpacing: 0.8, margin: '16px 0 8px' }}>{t}</div>
  const chip = (on) => ({ padding: '7px 12px', borderRadius: 8, border: `1.5px solid ${on ? WALNUT : BORDER}`, background: on ? WALNUT : WHITE, color: on ? WHITE : WALNUT, cursor: 'pointer', fontSize: 13, fontFamily: 'inherit' })

  return (
    <div style={S.modalOverlay}>
      <div style={{ ...S.modal, maxWidth: 560, maxHeight: '92vh', overflowY: 'auto' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h3 style={{ margin: 0, fontSize: 20, fontWeight: 700, color: WALNUT, fontFamily: "'Cormorant Garamond', Georgia, serif" }}>New appointment</h3>
          <button style={S.modalClose} onClick={onClose}>✕</button>
        </div>
        <div style={{ fontSize: 13, color: SAGE, marginTop: 4 }}>
          {date.toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })} · {LOCATIONS.find(l => l.id === loc)?.name}
        </div>

        {/* Client */}
        {sectionLabel('Client')}
        {client ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', border: `1px solid ${BORDER}`, borderRadius: 10, background: CREAM }}>
            <div style={{ flex: 1 }}>
              <div style={{ fontWeight: 700, color: WALNUT }}>{client.first_name} {client.last_name || ''}
                {history && <span style={{ fontWeight: 400, fontSize: 12, color: SAGE, marginLeft: 8 }}>{history.visits ? `${history.visits} visit${history.visits > 1 ? 's' : ''}` : 'NEW client'}</span>}</div>
              <div style={{ fontSize: 12, color: SAGE }}>{[client.phone, client.email].filter(Boolean).join(' · ') || 'No contact details'}</div>
              {history?.notes && <div style={{ fontSize: 12, color: WALNUT, marginTop: 4 }}>📝 {history.notes}</div>}
            </div>
            <button style={S.adminSmBtn} onClick={() => { setClient(null); setSearch('') }}>Change</button>
          </div>
        ) : isNew ? (
          <>
            <div style={S.formRow}>
              <div style={S.formField}><label style={S.fieldLabel}>First name *</label><input style={S.input} value={firstName} onChange={e => setFirstName(e.target.value)} autoFocus /></div>
              <div style={S.formField}><label style={S.fieldLabel}>Last name</label><input style={S.input} value={lastName} onChange={e => setLastName(e.target.value)} /></div>
            </div>
            <div style={S.formRow}>
              <div style={S.formField}><label style={S.fieldLabel}>Mobile</label><input style={S.input} type="tel" value={mobile} onChange={e => setMobile(e.target.value)} placeholder="04XX XXX XXX" /></div>
              <div style={S.formField}><label style={S.fieldLabel}>Email</label><input style={S.input} type="email" value={email} onChange={e => setEmail(e.target.value)} /></div>
            </div>
            <button style={{ ...S.adminSmBtn, marginTop: -4 }} onClick={() => setIsNew(false)}>← Search existing clients instead</button>
          </>
        ) : (
          <div style={{ position: 'relative' }}>
            <div style={{ display: 'flex', gap: 8 }}>
              <input style={{ ...S.input, flex: 1, margin: 0 }} value={search} onChange={e => setSearch(e.target.value)} placeholder="Search by name, mobile or email" autoFocus />
              <button style={S.adminSmBtn} onClick={() => { setIsNew(true); const w = search.trim().split(/\s+/); if (search && !/\d|@/.test(search)) { setFirstName(w[0] || ''); setLastName(w.slice(1).join(' ')) } else if (/@/.test(search)) setEmail(search.trim()); else if (/\d/.test(search)) setMobile(search.trim()) }}>+ New client</button>
            </div>
            {results.length > 0 && (
              <div style={{ border: `1px solid ${BORDER}`, borderRadius: 10, marginTop: 6, overflow: 'hidden' }}>
                {results.map(r => (
                  <div key={r.id} onClick={() => { setClient(r); setResults([]) }} style={{ padding: '9px 12px', cursor: 'pointer', borderBottom: `1px solid ${BORDER}`, background: WHITE }}
                    onMouseEnter={e => e.currentTarget.style.background = CREAM} onMouseLeave={e => e.currentTarget.style.background = WHITE}>
                    <div style={{ fontWeight: 600, color: WALNUT, fontSize: 14 }}>{r.first_name} {r.last_name || ''}</div>
                    <div style={{ fontSize: 12, color: SAGE }}>{[r.phone, r.email].filter(Boolean).join(' · ')}</div>
                  </div>
                ))}
              </div>
            )}
            {search.trim().length >= 2 && results.length === 0 && <div style={{ fontSize: 12, color: SAGE, marginTop: 6 }}>No match yet — keep typing, or tap + New client.</div>}
          </div>
        )}

        {/* Treatments */}
        {sectionLabel('Treatments')}
        <div style={S.formRow}>
          <div style={S.formField}>
            <label style={S.fieldLabel}>Therapist</label>
            <select style={S.input} value={staffId} onChange={e => { setStaffId(e.target.value); setWarning('') }}>
              {staff.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </div>
          <div style={S.formField}>
            <label style={S.fieldLabel}>Start time</label>
            <select style={S.input} value={`${startH}:${startM}`} onChange={e => { const [h, m] = e.target.value.split(':').map(Number); setStartH(h); setStartM(m); setWarning('') }}>
              {timeOptions.map(t => <option key={`${t.h}:${t.m}`} value={`${t.h}:${t.m}`}>{t.label}</option>)}
            </select>
          </div>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {lines.map(li => {
            const it = item(li)
            const options = li.type === 'service' ? services : addonChoices
            const [s, e] = rowTimes[li.key]
            const notForStaff = li.type === 'service' && it && staffId && !(it.staff || []).includes(staffId)
            return (
              <div key={li.key} style={{ border: `1px solid ${BORDER}`, borderRadius: 10, padding: '8px 10px', background: li.type === 'addon' ? CREAM : WHITE }}>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <select style={{ ...S.input, flex: 1, margin: 0, fontSize: 13 }} value={li.id} onChange={e => { setLine(li.key, { id: e.target.value, price: '' }); setWarning('') }}>
                    <option value="">{li.type === 'service' ? 'Choose a treatment…' : 'Choose an add-on…'}</option>
                    {options.map(o => <option key={o.id} value={o.id}>{li.type === 'addon' ? '+ ' : ''}{o.name}</option>)}
                  </select>
                  <span style={{ fontSize: 13, color: SAGE }}>$</span>
                  <input style={{ ...S.input, width: 80, margin: 0, textAlign: 'right' }} inputMode="decimal" value={li.price !== '' ? li.price : (it ? it.price : '')} onChange={e => setLine(li.key, { price: e.target.value })} disabled={!it} />
                  {lines.length > 1 && <button style={{ ...S.modalClose, fontSize: 14 }} onClick={() => removeLine(li.key)}>✕</button>}
                </div>
                {it && <div style={{ fontSize: 12, color: SAGE, marginTop: 5 }}>{hm(s)} – {hm(e)} · {fmt(it.duration || 0) || 'no extra time'}{li.price !== '' && Number(li.price) !== it.price ? ` · menu price $${it.price}` : ''}</div>}
                {notForStaff && <div style={{ fontSize: 12, color: '#a0522d', marginTop: 3 }}>{staff.find(x => x.id === staffId)?.name} isn't set up for this treatment.</div>}
              </div>
            )
          })}
        </div>
        <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
          <button style={S.adminSmBtn} onClick={() => addLine('service')}>+ Treatment</button>
          <button style={S.adminSmBtn} onClick={() => addLine('addon')}>+ Add-on</button>
        </div>
        {totalPrice > 0 && (
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 14, color: WALNUT, marginTop: 12, padding: '10px 12px', background: CREAM, borderRadius: 8 }}>
            <span>{hm(startH * 60 + startM)} – {hm(startH * 60 + startM + totalDuration)} · {fmt(totalDuration)} <span style={{ color: SAGE }}>(+15 min reset)</span></span>
            <b>${totalPrice.toFixed(2)}</b>
          </div>
        )}

        {/* Deposit */}
        {sectionLabel('Deposit')}
        {!depOpen ? (
          <button style={S.adminSmBtn} onClick={() => { setDepOpen(true); if (!depAmount && totalPrice) setDepAmount((Math.round(totalPrice * (DEFAULT_SETTINGS.depositPercent || 50)) / 100).toFixed(2)) }}>+ Add deposit</button>
        ) : (
          <div style={{ background: CREAM, borderRadius: 10, padding: 12 }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <span style={{ fontSize: 13, color: WALNUT }}>$</span>
              <input style={{ ...S.input, width: 110, margin: 0, textAlign: 'right' }} inputMode="decimal" value={depAmount} onChange={e => setDepAmount(e.target.value)} />
              {[['card', 'EFTPOS'], ['cash', 'Cash'], ['bank_transfer', 'Bank transfer']].map(([m, l]) => <button key={m} style={chip(depMethod === m)} onClick={() => setDepMethod(m)}>{l}</button>)}
              <button style={{ ...S.modalClose, fontSize: 14, marginLeft: 'auto' }} onClick={() => { setDepOpen(false); setDepAmount('') }}>✕</button>
            </div>
            <div style={{ fontSize: 12, color: SAGE, marginTop: 6 }}>Taken now (e.g. over the phone by card). {deposit > 0 && totalPrice > 0 ? `$${(totalPrice - deposit).toFixed(2)} left to pay on the day.` : ''}</div>
          </div>
        )}

        {/* Status + notes */}
        {sectionLabel('Booking')}
        <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
          {[['confirmed', 'Confirmed'], ['pencilled', 'Pencilled-in']].map(([val, lbl]) => (
            <button key={val} onClick={() => setStatus(val)} style={{ ...chip(status === val), flex: 1, padding: '9px 12px' }}>{lbl}</button>
          ))}
        </div>
        <input style={S.input} value={notes} onChange={e => setNotes(e.target.value)} placeholder="Note for this booking (optional)" />

        {warning && <div style={{ color: '#8a5a00', fontSize: 13, marginTop: 12, padding: '10px 14px', background: '#fff6e0', borderRadius: 8 }}>⚠ {warning}</div>}
        {error && <div style={{ color: '#c0392b', fontSize: 13, marginTop: 12, padding: '10px 14px', background: '#fdf0ee', borderRadius: 8 }}>{error}</div>}

        <div style={{ display: 'flex', gap: 12, marginTop: 18 }}>
          <button style={{ ...S.ghostBtn, flex: 1 }} onClick={onClose} disabled={loading}>Cancel</button>
          <button style={{ ...S.primaryBtn, flex: 2, opacity: loading ? 0.7 : 1 }} onClick={save} disabled={loading}>{loading ? 'Saving…' : warning ? 'Save anyway' : 'Save appointment'}</button>
        </div>
      </div>
    </div>
  )
}

// ── Consultation answers in admin ─────────────────────────────────────────────
const CONSULT_ALERT_IDS = ['allergies', 'sensitive', 'sensitive_detail', 'oils', 'injuries', 'pregnant', 'weeks_postpartum', 'chemo', 'mental_health', 'scalp']
function ConsultAnswers({ resp }) {
  const form = CONSULT_FORMS[resp.form_key]
  if (!form) return null
  const show = (v) => Array.isArray(v) ? v.join(', ') : v === true ? 'Yes' : v
  const answered = form.fields.filter(f => f.type !== 'note' && f.id !== 'name' && show(resp.answers?.[f.id]))
  const alerts = answered.filter(f => CONSULT_ALERT_IDS.includes(f.id) && !/^(no|none)$/i.test(String(show(resp.answers[f.id]))))
  return (
    <div style={{ fontSize: 13, color: WALNUT, lineHeight: 1.5 }}>
      {alerts.length > 0 && (
        <div style={{ background: '#fff6e0', borderRadius: 8, padding: '8px 10px', marginBottom: 8 }}>
          {alerts.map(f => <div key={f.id}><b>⚠ {f.label.replace(/\?.*$/, '?').slice(0, 70)}</b> {show(resp.answers[f.id])}</div>)}
        </div>
      )}
      {answered.filter(f => !alerts.includes(f)).map(f => (
        <div key={f.id} style={{ padding: '4px 0', borderBottom: `1px dashed ${BORDER}` }}>
          <span style={{ color: SAGE }}>{f.label.replace(/\?.*$/, '?').replace(/\(.*\)/, '').slice(0, 90)} </span>{show(resp.answers[f.id])}
        </div>
      ))}
      <div style={{ color: SAGE, fontSize: 12, marginTop: 6 }}>{form.title} · sent {new Date(resp.submitted_at).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' })}</div>
    </div>
  )
}

function ConsultSection({ appt, clientName, clientEmail }) {
  const [resp, setResp] = useState(undefined)
  const [open, setOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const [token, setToken] = useState(appt.consult_token || null)
  useEffect(() => {
    if (!supabase) return
    supabase.from('consult_responses').select('*').eq('appointment_id', appt.id).maybeSingle()
      .then(({ data, error }) => setResp(error ? null : data || null))
    if (!appt.consult_token) supabase.from('appointments').select('consult_token').eq('id', appt.id).maybeSingle()
      .then(({ data }) => { if (data?.consult_token) setToken(data.consult_token) })
  }, [appt.id])
  if (resp === undefined) return null
  const link = token ? `${window.location.origin}/consult/${token}` : null
  const first = (clientName || '').split(' ')[0]
  const mailto = link && clientEmail ? `mailto:${clientEmail}?subject=${encodeURIComponent('Your Vihara consultation form')}&body=${encodeURIComponent(`Hi ${first},\n\nBefore your visit, please take a few minutes to complete your consultation form so we can tailor your ritual to you:\n\n${link}\n\nWith warmth,\nThe Vihara team`)}` : null
  return (
    <div style={{ display: 'flex', gap: 10, padding: '6px 0', fontSize: 14, color: WALNUT, alignItems: 'flex-start' }}>
      <span style={{ width: 18, color: SAGE, textAlign: 'center' }}>📋</span>
      <div style={{ flex: 1 }}>
        {resp ? (<>
          <div><b style={{ color: '#2e7d4f' }}>Consultation form done</b> <button onClick={() => setOpen(o => !o)} style={{ ...S.adminSmBtn, padding: '2px 10px', fontSize: 12, marginLeft: 6 }}>{open ? 'Hide' : 'View answers'}</button></div>
          {open && <div style={{ marginTop: 8 }}><ConsultAnswers resp={resp} /></div>}
        </>) : (<>
          <div style={{ color: SAGE }}>Consultation form not done yet</div>
          {link ? (
            <div style={{ display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' }}>
              {mailto && <a href={mailto} style={{ ...S.adminSmBtn, padding: '4px 10px', fontSize: 12, textDecoration: 'none' }}>✉ Email the form</a>}
              <button style={{ ...S.adminSmBtn, padding: '4px 10px', fontSize: 12 }} onClick={() => { navigator.clipboard?.writeText(link); setCopied(true); setTimeout(() => setCopied(false), 2000) }}>{copied ? '✓ Copied' : 'Copy link (for SMS)'}</button>
            </div>
          ) : <div style={{ fontSize: 12, color: SAGE }}>Run the consultation-forms database update to enable links.</div>}
        </>)}
      </div>
    </div>
  )
}

function ClientConsults({ clientId }) {
  const [list, setList] = useState([])
  const [open, setOpen] = useState(null)
  useEffect(() => {
    if (!supabase || !clientId) return
    supabase.from('consult_responses').select('*').eq('client_id', clientId).order('submitted_at', { ascending: false })
      .then(({ data }) => setList(data || []))
  }, [clientId])
  if (!list.length) return null
  return (
    <div style={S.adminCard}>
      <h3 style={S.adminCardTitle}>Consultation forms</h3>
      {list.map(r => (
        <div key={r.id} style={{ borderBottom: `1px solid ${BORDER}`, padding: '8px 0' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 14, color: WALNUT }}>
            <span>{CONSULT_FORMS[r.form_key]?.title || r.form_key} · {new Date(r.submitted_at).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' })}</span>
            <button style={S.adminSmBtn} onClick={() => setOpen(open === r.id ? null : r.id)}>{open === r.id ? 'Hide' : 'View'}</button>
          </div>
          {open === r.id && <div style={{ marginTop: 8 }}><ConsultAnswers resp={r} /></div>}
        </div>
      ))}
    </div>
  )
}

// ── Appointment Detail Modal ──────────────────────────────────────────────────
function ApptDetailModal({ appt, group, staff, allServices, onClose, onStatusChange, onBookNext, onReschedule }) {
  const [isNew, setIsNew] = useState(false)
  const [confirmCancel, setConfirmCancel] = useState(false)
  useEffect(() => {
    // NEW badge: no earlier visits for this client
    if (!supabase || !appt.client_id) return
    supabase.from('appointments').select('id', { count: 'exact', head: true })
      .eq('client_id', appt.client_id).lt('start_time', appt.start_time).not('status', 'in', '("cancelled")')
      .then(({ count }) => setIsNew((count || 0) === 0))
  }, [appt.id])
  const [mode, setMode] = useState('view')
  const [saving, setSaving] = useState(false)
  const [copied, setCopied] = useState(false)
  const [apptData, setApptData] = useState(appt)
  const [fetchedSvc, setFetchedSvc] = useState(appt.appointment_services?.[0] || null)

  // Fetch appointment_services directly in case the join didn't return them
  useEffect(() => {
    if (!fetchedSvc && supabase && apptData.id) {
      supabase.from('appointment_services').select('service_name, duration_mins, price').eq('appointment_id', apptData.id)
        .then(({ data }) => { if (data?.[0]) setFetchedSvc(data[0]) })
    }
  }, [apptData.id])

  const client = apptData.clients
  const svc = fetchedSvc
  const staffMember = staff.find(s => s.id === apptData.staff_id)
  const start = new Date(apptData.start_time)
  const end   = new Date(apptData.end_time)

  const [firstName, setFirstName] = useState(client?.first_name || '')
  const [lastName,  setLastName]  = useState(client?.last_name  || '')
  const [email,     setEmail]     = useState(client?.email      || '')
  const [mobile,    setMobile]    = useState(client?.phone      || '')
  const [serviceId, setServiceId] = useState(svc ? allServices?.find(s => s.name === svc.service_name)?.id || '' : '')
  const [staffId,   setStaffId]   = useState(apptData.staff_id || '')
  const [startH,    setStartH]    = useState(start.getHours())
  const [startM,    setStartM]    = useState(start.getMinutes())
  const [status,    setStatus]    = useState(apptData.status || 'confirmed')
  const [notes,     setNotes]     = useState(apptData.notes || '')
  const [error,     setError]     = useState('')

  const editSvc = allServices?.find(s => s.id === serviceId)

  const timeOptions = []
  for (let h = 8; h <= 20; h++) {
    for (const m of [0, 15, 30, 45]) {
      timeOptions.push({ h, m, label: `${h > 12 ? h-12 : h === 0 ? 12 : h}:${String(m).padStart(2,'0')}${h >= 12 ? 'pm' : 'am'}` })
    }
  }

  const updateStatus = async (newStatus) => {
    if (!supabase) return
    await supabase.from('appointments').update({ status: newStatus }).eq('id', apptData.id)
    onStatusChange()
  }

  const saveEdit = async () => {
    if (!firstName.trim()) { setError('First name is required.'); return }
    setSaving(true); setError('')
    try {
      const dateStr = start.toLocaleDateString('en-CA')
      const endMin = startH * 60 + startM + (editSvc?.duration || apptData.duration_mins || 60)
      const startISO = new Date(`${dateStr}T${String(startH).padStart(2,'0')}:${String(startM).padStart(2,'0')}:00${melOffset(dateStr)}`).toISOString()
      const endISO   = new Date(`${dateStr}T${String(Math.floor(endMin/60)).padStart(2,'0')}:${String(endMin%60).padStart(2,'0')}:00${melOffset(dateStr)}`).toISOString()

      if (supabase) {
        // Update client. If this booking has no client yet, or its client is shared with the
        // other guest of a couples booking, give this guest their own client record instead of
        // renaming the other guest.
        const low = (x) => (x || '').trim().toLowerCase()
        const nameChanged = !client || low(firstName) !== low(client.first_name) || low(lastName) !== low(client.last_name)
        let shared = false
        if (apptData.client_id && nameChanged) {
          const { count } = await supabase.from('appointments').select('id', { count: 'exact', head: true })
            .eq('client_id', apptData.client_id).eq('start_time', apptData.start_time).neq('id', apptData.id)
          shared = (count || 0) > 0
        }
        if (!apptData.client_id || shared) {
          // Don't copy the other guest's email or mobile onto this guest
          const em = email.trim() && low(email) !== low(client?.email) ? email.trim() : null
          const ph = mobile.trim() && mobile.replace(/\D/g, '') !== (client?.phone || '').replace(/\D/g, '') ? mobile.trim() : null
          let newId = null
          if (em) {
            const { data: ex } = await supabase.from('clients').select('id').eq('email', em).maybeSingle()
            if (ex) newId = ex.id
          }
          if (!newId) {
            const { data: nc, error: cErr } = await supabase.from('clients').insert({ first_name: firstName.trim(), last_name: lastName.trim() || null, email: em, phone: ph }).select('id').single()
            if (cErr) throw cErr
            newId = nc.id
          }
          await supabase.from('appointments').update({ client_id: newId }).eq('id', apptData.id)
          await supabase.from('invoices').update({ client_id: newId }).eq('appointment_id', apptData.id)
        } else {
          await supabase.from('clients').update({ first_name: firstName.trim(), last_name: lastName.trim() || null, email: email.trim() || null, phone: mobile.trim() || null }).eq('id', apptData.client_id)
        }
        // Update appointment
        await supabase.from('appointments').update({
          staff_id: staffId || null, start_time: startISO, end_time: endISO,
          duration_mins: editSvc?.duration || apptData.duration_mins,
          total_price: editSvc?.price || apptData.total_price,
          status, notes: notes.trim() || null,
        }).eq('id', apptData.id)
        // Update service record if changed
        if (editSvc && editSvc.name !== svc?.service_name) {
          await supabase.from('appointment_services').update({ service_name: editSvc.name, duration_mins: editSvc.duration, price: editSvc.price }).eq('appointment_id', apptData.id)
        }
      }
      onStatusChange() // refresh calendar
    } catch(e) { setError(`Error: ${e?.message}`) }
    finally { setSaving(false) }
  }

  // Payment request helpers
  const serviceName = svc?.service_name || editSvc?.name || '—'
  const price = apptData.total_price
  const ref = `VH${apptData.id.slice(-6).toUpperCase()}`
  const dateLabel = start.toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long' })
  const timeLabel = fmtTime(start.getHours(), start.getMinutes())
  const isPartnerNoDetails = !client && /Couples partner/.test(`${apptData.notes || ''} ${apptData.staff_notes || ''}`)
  const clientName = `${client?.first_name || ''} ${client?.last_name || ''}`.trim() || (isPartnerNoDetails ? 'Guest 2' : 'Guest')

  const payUrl = `https://vihara-booking.vercel.app/pay/${ref}`
  const buildMailto = () => {
    const subject = encodeURIComponent(`Payment request — ${serviceName} at Vihara Head Spa & Blow Dry Lounge`)
    const body = encodeURIComponent(
      `Hi ${clientName.split(' ')[0]},\n\nThank you for booking with us — we look forward to seeing you!\n\nYour appointment details:\n` +
      `Service: ${serviceName}\nDate: ${dateLabel}\nTime: ${timeLabel}\nTotal: $${price}\n\n` +
      `To complete your booking, please pay securely online:\n${payUrl}\n\n` +
      `Booking reference: ${ref}\n\n` +
      `If you have any questions, don't hesitate to get in touch.\n\nWarm regards,\nVihara Head Spa & Blow Dry Lounge\n1 Chandler Street, Parkdale VIC 3195`
    )
    return `mailto:${client?.email || ''}?subject=${subject}&body=${body}`
  }
  const smsBody = `Hi ${clientName.split(' ')[0]}, your ${serviceName} at Vihara Head Spa is confirmed for ${dateLabel} at ${timeLabel}. Pay securely here: ${payUrl} — ref ${ref}. See you soon!`

  if (mode === 'checkout') {
    const others = (group || []).filter(g => g.id !== apptData.id && !['completed', 'cancelled', 'no_show'].includes(g.status))
    return <CheckoutModal appts={[apptData, ...others]} onBack={() => setMode('view')} onDone={onStatusChange} />
  }

  if (mode === 'edit') {
    return (
      <div style={S.modalOverlay}>
        <div style={S.modal}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 20 }}>
            <h3 style={{ margin: 0, fontSize: 18, fontWeight: 700, color: WALNUT, fontFamily: "'Cormorant Garamond', Georgia, serif" }}>Edit appointment</h3>
            <button style={S.modalClose} onClick={() => setMode('view')}>✕</button>
          </div>
          <div style={S.formRow}>
            <div style={S.formField}><label style={S.fieldLabel}>First name *</label><input style={S.input} value={firstName} onChange={e => setFirstName(e.target.value)} /></div>
            <div style={S.formField}><label style={S.fieldLabel}>Last name</label><input style={S.input} value={lastName} onChange={e => setLastName(e.target.value)} /></div>
          </div>
          <div style={S.formRow}>
            <div style={S.formField}><label style={S.fieldLabel}>Mobile</label><input style={S.input} value={mobile} onChange={e => setMobile(e.target.value)} /></div>
            <div style={S.formField}><label style={S.fieldLabel}>Email</label><input style={S.input} value={email} onChange={e => setEmail(e.target.value)} /></div>
          </div>
          <div style={S.formField}>
            <label style={S.fieldLabel}>Service</label>
            <select style={S.input} value={serviceId} onChange={e => setServiceId(e.target.value)}>
              <option value="">— {svc?.service_name || 'Keep existing'} —</option>
              {allServices?.map(s => <option key={s.id} value={s.id}>{s.name} · {fmt(s.duration)} · ${s.price}</option>)}
            </select>
          </div>
          <div style={S.formRow}>
            <div style={S.formField}>
              <label style={S.fieldLabel}>Staff</label>
              <select style={S.input} value={staffId} onChange={e => setStaffId(e.target.value)}>
                {staff.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </div>
            <div style={S.formField}>
              <label style={S.fieldLabel}>Start time</label>
              <select style={S.input} value={`${startH}:${startM}`} onChange={e => { const [h,m] = e.target.value.split(':').map(Number); setStartH(h); setStartM(m) }}>
                {timeOptions.map(t => <option key={`${t.h}:${t.m}`} value={`${t.h}:${t.m}`}>{t.label}</option>)}
              </select>
            </div>
          </div>
          <div style={S.formField}>
            <label style={S.fieldLabel}>Status</label>
            <div style={{ display: 'flex', gap: 8 }}>
              {[['pencilled','Pencilled-in'],['confirmed','Confirmed'],['completed','Completed'],['cancelled','Cancelled']].map(([val,lbl]) => (
                <button key={val} onClick={() => setStatus(val)}
                  style={{ flex: 1, padding: '7px 6px', borderRadius: 8, border: `1.5px solid ${status === val ? GOLD : BORDER}`, background: status === val ? GOLD : WHITE, color: status === val ? WHITE : WALNUT, cursor: 'pointer', fontSize: 11, fontFamily: 'system-ui, sans-serif' }}>
                  {lbl}
                </button>
              ))}
            </div>
          </div>
          <div style={S.formField}><label style={S.fieldLabel}>Notes</label><input style={S.input} value={notes} onChange={e => setNotes(e.target.value)} placeholder="Any notes…" /></div>
          {error && <div style={{ color: '#c0392b', fontSize: 13, marginTop: 8, padding: '8px 12px', background: '#fdf0ee', borderRadius: 8 }}>{error}</div>}
          <div style={{ display: 'flex', gap: 10, marginTop: 20 }}>
            <button style={{ ...S.ghostBtn, flex: 1 }} onClick={() => setMode('view')} disabled={saving}>Back</button>
            <button style={{ ...S.primaryBtn, flex: 2, opacity: saving ? 0.7 : 1 }} onClick={saveEdit} disabled={saving}>{saving ? 'Saving…' : 'Save changes'}</button>
          </div>
        </div>
      </div>
    )
  }

  const services = (apptData.appointment_services || []).slice().sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0))
  const total = Number(apptData.total_price || 0)
  const paid = Number(apptData.deposit_paid || 0)
  const balance = Math.max(0, total - paid)
  const locName = LOCATIONS.find(l => l.id === apptData.location_id)?.name
  const done = ['completed', 'cancelled', 'no_show'].includes(apptData.status)
  const line = (icon, content) => (
    <div style={{ display: 'flex', gap: 10, padding: '6px 0', fontSize: 14, color: WALNUT, alignItems: 'flex-start' }}>
      <span style={{ width: 18, color: SAGE, textAlign: 'center' }}>{icon}</span><div style={{ flex: 1 }}>{content}</div>
    </div>
  )

  return (
    <div style={S.modalOverlay} onClick={onClose}>
      <div style={{ ...S.modal, maxWidth: 460, padding: 0 }} onClick={e => e.stopPropagation()}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '16px 22px', borderBottom: `1px solid ${BORDER}` }}>
          <span style={{ fontSize: 15, fontWeight: 700, color: WALNUT }}>
            {apptData.status === 'cancelled' ? 'Cancelled appointment' : apptData.status === 'no_show' ? 'Did not show' : balance === 0 && total > 0 ? 'Paid appointment' : 'Appointment'}
          </span>
          <button style={S.modalClose} onClick={onClose}>✕</button>
        </div>

        <div style={{ padding: '14px 22px', background: CREAM, borderBottom: `1px solid ${BORDER}` }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 18, fontWeight: 700, color: WALNUT }}>{clientName}</span>
            {isNew && <span style={{ fontSize: 11, fontWeight: 700, color: SAGE, border: `1px solid ${SAGE}`, borderRadius: 10, padding: '1px 8px' }}>NEW</span>}
          </div>
          <div style={{ fontSize: 13, color: SAGE, marginTop: 2 }}>
            {client?.phone && <a href={`tel:${client.phone.replace(/\s/g, '')}`} style={{ color: SAGE }}>{client.phone}</a>}
            {client?.phone && client?.email ? ' · ' : ''}
            {client?.email && <a href={`mailto:${client.email}`} style={{ color: SAGE }}>{client.email}</a>}
          </div>
          {isPartnerNoDetails && (
            <button onClick={() => setMode('edit')} style={{ marginTop: 8, padding: '6px 12px', borderRadius: 8, border: `1px solid ${GOLD}`, background: WHITE, color: WALNUT, cursor: 'pointer', fontSize: 13 }}>
              Add guest 2's details
            </button>
          )}
        </div>

        <div style={{ padding: '14px 22px' }}>
          <div style={{ fontSize: 16, fontWeight: 700, color: WALNUT, marginBottom: 2 }}>{services[0]?.service_name || serviceName}</div>
          {services.slice(1).map((x, k) => x.service_name?.startsWith('Add-on: ')
            ? <div key={k} style={{ display: 'inline-block', margin: '4px 6px 0 0', padding: '2px 10px', borderRadius: 8, background: WALNUT, color: WHITE, fontSize: 13, fontWeight: 600 }}>+ Add-on: {x.service_name.replace('Add-on: ', '')}{x.duration_mins ? ` · ${x.duration_mins} min` : ''}</div>
            : <div key={k} style={{ fontSize: 13, color: SAGE }}>{x.service_name}</div>)}

          {!done && (
            <div style={{ display: 'flex', gap: 8, margin: '12px 0 6px', flexWrap: 'wrap' }}>
              <button style={{ ...S.adminSmBtn, padding: '6px 14px', fontSize: 13 }} onClick={() => setMode('edit')}>Edit</button>
              <button style={{ ...S.adminSmBtn, padding: '6px 14px', fontSize: 13 }} onClick={() => onReschedule ? onReschedule(apptData) : setMode('edit')}>Reschedule</button>
              {onBookNext && client && <button style={{ ...S.adminSmBtn, padding: '6px 14px', fontSize: 13 }} onClick={() => onBookNext({ ...client, id: apptData.client_id })}>Book next</button>}
              <button style={{ ...S.adminSmBtn, padding: '6px 14px', fontSize: 13, color: '#c0392b', borderColor: confirmCancel ? '#c0392b' : BORDER }}
                onClick={() => confirmCancel ? updateStatus('cancelled') : setConfirmCancel(true)}>
                {confirmCancel ? 'Tap again to cancel' : 'Cancel'}
              </button>
            </div>
          )}
          {done && onBookNext && client && (
            <div style={{ margin: '12px 0 6px' }}>
              <button style={{ ...S.adminSmBtn, padding: '6px 14px', fontSize: 13 }} onClick={() => onBookNext({ ...client, id: apptData.client_id })}>Book next</button>
            </div>
          )}

          {line('👤', staffMember?.name || '—')}
          {locName && line('📍', locName)}
          {line(apptData.booked_online ? '☁' : '✎', apptData.booked_online ? 'Booked online' : 'Booked by staff')}
          {line('🕐', <>
            {fmtTime(start.getHours(), start.getMinutes())} – {fmtTime(end.getHours(), end.getMinutes())}, {start.toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short' })}
            <div style={{ fontSize: 12, color: SAGE }}>15 minutes reset time after</div>
          </>)}
          {apptData.notes && line('📝', <span><span style={{ color: SAGE }}>Client note: </span>{apptData.notes}</span>)}
          {apptData.staff_notes && line((apptData.staff_notes || '').includes('CHECK:') ? '⚠' : 'ℹ', <span style={{ fontSize: 13 }}>{apptData.staff_notes}</span>)}
          {!isBusy(apptData) && <ConsultSection appt={apptData} clientName={clientName} clientEmail={client?.email} />}
        </div>

        <div style={{ margin: '0 22px', ...S.adminCard }}>
          <div style={S.adminRow}><span style={{ color: SAGE }}>Total</span><span>${total.toFixed(2)}</span></div>
          <div style={S.adminRow}><span style={{ color: SAGE }}>Paid</span><span>${paid.toFixed(2)}</span></div>
          <div style={{ ...S.adminRow, borderBottom: 'none' }}><span style={{ color: SAGE }}>To pay on the day</span><span style={{ fontWeight: 700, color: balance > 0 ? GOLD : WALNUT }}>${balance.toFixed(2)}</span></div>
        </div>

        <div style={{ padding: '0 22px 4px' }}>
          {balance > 0 && !done && (<>
        {/* Payment request */}
        <div style={{ background: CREAM, borderRadius: 10, padding: '14px 16px', margin: '14px 0' }}>
          <div style={{ fontSize: 13, fontWeight: 600, color: WALNUT, marginBottom: 10 }}>Request payment — ${balance.toFixed(2)} to pay</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {client?.email ? (
              <a href={buildMailto()} style={{ ...S.primaryBtn, display: 'block', textAlign: 'center', textDecoration: 'none', padding: '10px 16px', fontSize: 13 }}>
                ✉ Send payment request email
              </a>
            ) : (
              <div style={{ fontSize: 12, color: SAGE }}>Add client email to send payment request.</div>
            )}
            {client?.phone ? (
              <button style={{ ...S.ghostBtn, width: '100%', fontSize: 12 }} onClick={() => { navigator.clipboard?.writeText(smsBody); setCopied(true); setTimeout(() => setCopied(false), 2000) }}>
                {copied ? '✓ Copied!' : '📱 Copy SMS payment request'}
              </button>
            ) : (
              <div style={{ fontSize: 12, color: SAGE }}>Add client mobile to send payment request via SMS.</div>
            )}
          </div>
        </div>

          </>)}
        </div>

        <div style={{ padding: '0 22px 22px' }}>
          {!done && (
            <button onClick={() => setMode('checkout')}
              style={{ width: '100%', padding: '13px 0', marginBottom: 10, borderRadius: 8, border: 'none', background: WALNUT, color: WHITE, fontSize: 15, fontWeight: 700, cursor: 'pointer', fontFamily: 'inherit', letterSpacing: 0.3 }}>
              {(group || []).filter(g => g.id !== apptData.id && !['completed', 'cancelled', 'no_show'].includes(g.status)).length ? 'Checkout both guests' : 'Checkout'}
            </button>
          )}
          {!done ? (
            <div style={{ display: 'flex', border: `1px solid ${BORDER}`, borderRadius: 8, overflow: 'hidden' }}>
              <button style={{ flex: 1, padding: '10px 0', background: CREAM, border: 'none', borderRight: `1px solid ${BORDER}`, cursor: 'pointer', color: WALNUT, fontSize: 14 }} onClick={() => updateStatus('completed')}>Completed</button>
              <button style={{ flex: 1, padding: '10px 0', background: CREAM, border: 'none', cursor: 'pointer', color: '#c0392b', fontSize: 14 }} onClick={() => updateStatus('no_show')}>Did not show</button>
            </div>
          ) : (
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <ApptStatusBadge status={apptData.status} />
              <button style={{ ...S.adminSmBtn, marginLeft: 'auto' }} onClick={() => updateStatus('confirmed')}>Undo — back to confirmed</button>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

// ── Checkout (take payment on the day, like Timely) ───────────────────────────
const PAY_METHODS = [['card', 'Card (EFTPOS)'], ['cash', 'Cash'], ['gift_card', 'Gift card'], ['bank_transfer', 'Bank transfer']]
const cmoney = (n) => `$${Number(n || 0).toFixed(2)}`

// 6-digit gift card codes, checked against every existing card so none repeat
async function genGiftCode() {
  for (let i = 0; i < 20; i++) {
    const n = new Uint32Array(1); crypto.getRandomValues(n)
    const code = String(100000 + (n[0] % 900000))
    const { data } = await supabase.from('gift_cards').select('id').eq('code', code).maybeSingle()
    if (!data) return code
  }
  throw new Error('Could not make a new gift card code. Please try again.')
}

// "+ Add item" on the checkout bill: another treatment, an add-on, a product or a gift voucher
function AddCheckoutItem({ open, setOpen, onAdd, walkIn }) {
  const [id, setId] = useState('')
  const [name, setName] = useState('')
  const [price, setPrice] = useState('')
  const [to, setTo] = useState('')
  const [from, setFrom] = useState('')
  const [email, setEmail] = useState('')
  const [err, setErr] = useState('')
  const [vType, setVType] = useState('amount')    // gift voucher for an amount, or for a treatment
  useEffect(() => { setId(''); setName(''); setPrice(''); setTo(''); setFrom(''); setEmail(''); setErr(''); setVType('amount') }, [open])
  const services = DEFAULT_CATEGORIES.filter(c => !c.couples).flatMap(c => c.services)
  const allTreatments = DEFAULT_CATEGORIES.flatMap(c => c.services.map(s => ({ ...s, catName: c.name })))
  const list = open === 'service' ? services : open === 'addon' ? DEFAULT_ADDONS : (open === 'voucher' && vType === 'service') ? allTreatments : []
  const pick = (v) => { setId(v); const it = list.find(x => x.id === v); if (it) { setName(it.name); setPrice(String(it.price)) } }
  const chip = { padding: '6px 12px', borderRadius: 8, border: `1px solid ${BORDER}`, background: WHITE, color: WALNUT, cursor: 'pointer', fontSize: 13, fontFamily: 'inherit' }
  if (!open) return (
    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', padding: '8px 0 2px' }}>
      <span style={{ fontSize: 13, color: SAGE, alignSelf: 'center', marginRight: 2 }}>+ Add</span>
      {(walkIn ? [['voucher', '🎁 Gift voucher'], ['product', 'Product']] : [['service', 'Treatment'], ['addon', 'Add-on'], ['product', 'Product'], ['voucher', '🎁 Gift voucher']]).map(([k, l]) => <button key={k} style={chip} onClick={() => setOpen(k)}>{l}</button>)}
    </div>
  )
  const add = () => {
    const amt = Math.round((Number(price) || 0) * 100) / 100
    if (open === 'voucher') {
      if (vType === 'service' && !id) { setErr('Please choose the treatment.'); return }
      if (!(amt > 0)) { setErr('Please enter the voucher amount.'); return }
      if (email.trim() && !isEmail(email.trim())) { setErr('Please check the email address.'); return }
      const nice = (x) => x.trim().replace(/(^|[\s'-])(\p{L})/gu, (m, p1, c) => p1 + c.toUpperCase())
      onAdd({ kind: 'voucher', name: 'Gift voucher', price: amt, to: nice(to), from: nice(from), email: email.trim(), service: vType === 'service' ? name : '' })
      return
    }
    if (!name.trim()) { setErr(open === 'product' ? 'Please enter the product name.' : 'Please choose one.'); return }
    if (!(amt >= 0) || price === '') { setErr('Please enter the price.'); return }
    const it = list.find(x => x.id === id)
    onAdd({ kind: open, name: name.trim(), price: amt, duration: it?.duration || 0 })
  }
  const box = { ...S.input, margin: 0 }
  return (
    <div style={{ background: CREAM, borderRadius: 10, padding: 12, margin: '8px 0' }}>
      <div style={{ fontSize: 13, fontWeight: 700, color: WALNUT, marginBottom: 8 }}>{{ service: 'Add a treatment', addon: 'Add an add-on', product: 'Add a product', voucher: 'Sell a gift voucher' }[open]}</div>
      {(open === 'service' || open === 'addon') && (
        <select style={{ ...box, marginBottom: 8 }} value={id} onChange={e => pick(e.target.value)}>
          <option value="">Choose…</option>
          {list.map(x => <option key={x.id} value={x.id}>{x.name} · ${x.price}</option>)}
        </select>
      )}
      {open === 'product' && <input style={{ ...box, marginBottom: 8 }} value={name} onChange={e => setName(e.target.value)} placeholder="Product name, e.g. scalp oil" />}
      {open === 'voucher' && (<>
        <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
          {[['amount', 'Dollar amount'], ['service', 'A treatment']].map(([k, l]) => (
            <button key={k} onClick={() => { setVType(k); setId(''); setName(''); setPrice('') }}
              style={{ ...chip, background: vType === k ? WALNUT : WHITE, color: vType === k ? WHITE : WALNUT, border: `1px solid ${vType === k ? WALNUT : BORDER}` }}>{l}</button>
          ))}
        </div>
        {vType === 'service' && (
          <select style={{ ...box, marginBottom: 8 }} value={id} onChange={e => pick(e.target.value)}>
            <option value="">Choose the treatment…</option>
            {DEFAULT_CATEGORIES.map(c => (
              <optgroup key={c.id} label={c.name}>
                {c.services.map(x => <option key={x.id} value={x.id}>{x.name} · ${x.price}</option>)}
              </optgroup>
            ))}
          </select>
        )}
        <input style={{ ...box, marginBottom: 8 }} value={to} onChange={e => setTo(e.target.value)} placeholder="Who is it for? (optional)" />
        <input style={{ ...box, marginBottom: 8 }} value={from} onChange={e => setFrom(e.target.value)} placeholder="From (leave blank if it's this client)" />
        <input style={{ ...box, marginBottom: 8 }} type="email" value={email} onChange={e => setEmail(e.target.value)} placeholder="Recipient's email (optional)" />
      </>)}
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <span style={{ fontSize: 13, color: WALNUT }}>$</span>
        <input style={{ ...box, width: 110, textAlign: 'right' }} inputMode="decimal" value={price} onChange={e => setPrice(e.target.value)} placeholder={open === 'voucher' ? 'Amount' : 'Price'} />
        <button style={{ ...S.primaryBtn, padding: '8px 16px', fontSize: 13 }} onClick={add}>Add to bill</button>
        <button style={{ ...S.ghostBtn, padding: '8px 12px', fontSize: 13 }} onClick={() => setOpen(null)}>Cancel</button>
      </div>
      {open === 'voucher' && <div style={{ fontSize: 12, color: SAGE, marginTop: 6 }}>{vType === 'service' ? 'The voucher is for this treatment, worth its price today. ' : ''}A gift card code is made when checkout completes, valid for 3 years.</div>}
      {err && <div style={{ color: '#c0392b', fontSize: 13, marginTop: 6 }}>{err}</div>}
    </div>
  )
}

// Pick an existing client, or enter a new one (used by New sale)
function ClientPicker({ value, onChange }) {
  const [search, setSearch] = useState('')
  const [results, setResults] = useState([])
  const isNew = value?.isNew
  useEffect(() => {
    if (!supabase || value) return
    const words = search.trim().replace(/[%,()]/g, ' ').split(/\s+/).filter(Boolean)
    if (search.trim().length < 2) { setResults([]); return }
    const t = setTimeout(async () => {
      let q = supabase.from('clients').select('id, first_name, last_name, email, phone')
      for (const w of words) {
        const digits = w.replace(/\D/g, '')
        const ors = [`first_name.ilike.%${w}%`, `last_name.ilike.%${w}%`, `email.ilike.%${w}%`]
        if (digits.length >= 4) ors.push(`phone.ilike.%${digits.replace(/^61/, '0').split('').join('%')}%`)
        q = q.or(ors.join(','))
      }
      const { data } = await q.order('first_name').limit(6)
      setResults(data || [])
    }, 250)
    return () => clearTimeout(t)
  }, [search, value])
  const startNew = () => {
    const w = search.trim().split(/\s+/)
    const v = { isNew: true, first_name: '', last_name: '', phone: '', email: '' }
    if (/@/.test(search)) v.email = search.trim()
    else if (/\d/.test(search)) v.phone = search.trim()
    else if (search.trim()) { v.first_name = w[0]; v.last_name = w.slice(1).join(' ') }
    onChange(v)
  }
  const set = (k) => (e) => onChange({ ...value, [k]: e.target.value })
  if (value && !isNew) return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', border: `1px solid ${BORDER}`, borderRadius: 10, background: CREAM, marginBottom: 12 }}>
      <div style={{ flex: 1 }}>
        <div style={{ fontWeight: 700, color: WALNUT }}>{value.first_name} {value.last_name || ''}</div>
        <div style={{ fontSize: 12, color: SAGE }}>{[value.phone, value.email].filter(Boolean).join(' · ') || 'No contact details'}</div>
      </div>
      <button style={S.adminSmBtn} onClick={() => { onChange(null); setSearch('') }}>Change</button>
    </div>
  )
  if (isNew) return (
    <div style={{ marginBottom: 12 }}>
      <div style={S.formRow}>
        <div style={S.formField}><label style={S.fieldLabel}>First name *</label><input style={S.input} value={value.first_name} onChange={set('first_name')} autoFocus /></div>
        <div style={S.formField}><label style={S.fieldLabel}>Last name *</label><input style={S.input} value={value.last_name} onChange={set('last_name')} /></div>
      </div>
      <div style={S.formRow}>
        <div style={S.formField}><label style={S.fieldLabel}>Mobile</label><input style={S.input} type="tel" value={value.phone} onChange={set('phone')} placeholder="04XX XXX XXX" /></div>
        <div style={S.formField}><label style={S.fieldLabel}>Email</label><input style={S.input} type="email" value={value.email} onChange={set('email')} /></div>
      </div>
      <div style={{ fontSize: 12, color: SAGE, marginTop: -6 }}>A mobile or email is needed. <button style={{ ...S.adminSmBtn, padding: '2px 8px', fontSize: 12, marginLeft: 6 }} onClick={() => onChange(null)}>← Search instead</button></div>
    </div>
  )
  return (
    <div style={{ marginBottom: 12 }}>
      <div style={{ display: 'flex', gap: 8 }}>
        <input style={{ ...S.input, flex: 1, margin: 0 }} value={search} onChange={e => setSearch(e.target.value)} placeholder="Customer — search by name, mobile or email" autoFocus />
        <button style={S.adminSmBtn} onClick={startNew}>+ New client</button>
      </div>
      {results.length > 0 && (
        <div style={{ border: `1px solid ${BORDER}`, borderRadius: 10, marginTop: 6, overflow: 'hidden' }}>
          {results.map(r => (
            <div key={r.id} onClick={() => { onChange(r); setResults([]) }} style={{ padding: '8px 12px', cursor: 'pointer', borderBottom: `1px solid ${BORDER}`, background: WHITE }}
              onMouseEnter={e => e.currentTarget.style.background = CREAM} onMouseLeave={e => e.currentTarget.style.background = WHITE}>
              <div style={{ fontWeight: 600, color: WALNUT, fontSize: 14 }}>{r.first_name} {r.last_name || ''}</div>
              <div style={{ fontSize: 12, color: SAGE }}>{[r.phone, r.email].filter(Boolean).join(' · ')}</div>
            </div>
          ))}
        </div>
      )}
      {search.trim().length >= 2 && results.length === 0 && <div style={{ fontSize: 12, color: SAGE, marginTop: 6 }}>No match — tap + New client.</div>}
    </div>
  )
}

function CheckoutModal({ appts, locationId, onBack, onDone }) {
  // One bill for one booking, or for every guest of a couples booking
  const guestName = (a, i) => { const c = a.clients; return c ? `${c.first_name} ${c.last_name || ''}`.trim() : `Guest ${i + 1}` }
  const guests = appts.map((a, i) => ({
    a, name: guestName(a, i),
    items: (a.appointment_services || []).slice().sort((x, y) => (x.sort_order || 0) - (y.sort_order || 0)),
    total: Number(a.total_price || 0), paid: Number(a.deposit_paid || 0),
  }))
  // Extra items added at checkout: treatments, add-ons and products go on the (first) guest's
  // booking; gift vouchers are sold separately and become new gift cards
  const [extras, setExtras] = useState([])        // [{ key, kind, name, price, duration, to, email, from }]
  const [adding, setAdding] = useState(null)      // which "add item" form is open
  const [soldCards, setSoldCards] = useState(null)
  const extraSvc = extras.filter(e => e.kind !== 'voucher')
  const vouchers = extras.filter(e => e.kind === 'voucher')
  const extraSvcTotal = extraSvc.reduce((t, e) => t + e.price, 0)
  const voucherTotal = vouchers.reduce((t, e) => t + e.price, 0)
  const gTotals = guests.map((g, i) => g.total + (i === 0 ? extraSvcTotal : 0))
  const apptTotal = gTotals.reduce((t, x) => t + x, 0)
  // Walk-in sale (no booking): gift vouchers and products only
  const walkIn = guests.length === 0
  const [customer, setCustomer] = useState(null)   // walk-in: existing client, or { isNew, ...details }
  const productTotal = walkIn ? extraSvcTotal : 0
  const total = apptTotal + voucherTotal + productTotal
  const buyerName = guests[0]?.name || (customer ? `${customer.first_name || ''} ${customer.last_name || ''}`.trim() : '')
  let saleClientId = guests[0]?.a.client_id || (customer && !customer.isNew ? customer.id : null)
  const saleLoc = guests[0]?.a.location_id || locationId || LOCATIONS[0].id
  const alreadyPaid = guests.reduce((t, g) => t + g.paid, 0)
  const [discount, setDiscount] = useState('')
  const [pays, setPays] = useState([])            // [{ method, amount, code, giftId, giftLeft }]
  const [method, setMethod] = useState('card')
  const [amount, setAmount] = useState('')
  const [code, setCode] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [change, setChange] = useState(0)          // cash change to hand back

  const r2 = (n) => Math.round(n * 100) / 100
  const disc = Math.min(Math.max(0, Number(discount) || 0), apptTotal)
  const pays_ = pays
  const takenNow = pays.reduce((t, p) => t + p.amount, 0)
  const toPay = Math.max(0, r2(total - disc - alreadyPaid - takenNow))
  useEffect(() => { setAmount(toPay ? toPay.toFixed(2) : '') }, [toPay])

  // Tapping a payment method takes the amount shown. If that covers the bill it completes
  // straight away — except cash with change, which waits so the change can be handed over.
  const addPayment = async (m = method) => {
    setError('')
    let amt = r2(Number(amount) || 0)
    if (amt <= 0) { setError('Please enter an amount.'); return }
    let newChange = 0
    if (m === 'cash' && amt > toPay) { newChange = r2(amt - toPay); amt = toPay }
    if (m !== 'cash' && amt > toPay) amt = toPay
    let entry
    if (m === 'gift_card') {
      const c = code.trim().toUpperCase()
      if (!c) { setError('Please enter the gift card code.'); return }
      const { data: gc } = await supabase.from('gift_cards').select('id, code, remaining, is_active').ilike('code', c).maybeSingle()
      if (!gc) { setError(`No gift card found with code ${c}.`); return }
      const left = Number(gc.remaining) - pays.filter(p => p.giftId === gc.id).reduce((t, p) => t + p.amount, 0)
      if (left <= 0) { setError(`Gift card ${gc.code} has no balance left.`); return }
      if (amt > left) amt = r2(left)
      entry = { method: m, amount: amt, code: gc.code, giftId: gc.id, giftLeft: left - amt }
      setCode('')
    } else {
      entry = { method: m, amount: amt, ...(m === 'cash' ? { tendered: r2(amt + newChange) } : {}) }
    }
    const next = [...pays, entry]
    setPays(next)
    if (newChange) setChange(c => r2(c + newChange))
    const remaining = Math.max(0, r2(total - disc - alreadyPaid - next.reduce((t, p) => t + p.amount, 0)))
    if (remaining === 0 && !newChange && !change) complete(next)
  }

  const complete = async (pays = pays_) => {
    setError('')
    if (walkIn) {
      if (!customer) { setError('Please choose the customer, or tap + New client.'); return }
      if (customer.isNew) {
        if (!customer.first_name?.trim() || !customer.last_name?.trim()) { setError("Please enter the customer's first and last name."); return }
        if (!customer.phone?.trim() && !customer.email?.trim()) { setError('Please enter a mobile or email for the customer.'); return }
        if (customer.email?.trim() && !isEmail(customer.email.trim())) { setError('Please check the email address.'); return }
      }
    }
    setSaving(true)
    try {
      if (walkIn && customer?.isNew) {
        let id = null
        if (customer.email?.trim()) {
          const { data: ex } = await supabase.from('clients').select('id').ilike('email', customer.email.trim()).limit(1).maybeSingle()
          if (ex) id = ex.id
        }
        if (!id) {
          const { data: nc, error: cErr } = await supabase.from('clients').insert({ first_name: customer.first_name.trim(), last_name: customer.last_name.trim(), phone: customer.phone?.trim() || null, email: customer.email?.trim() || null }).select('id').single()
          if (cErr) throw cErr
          id = nc.id
        }
        saleClientId = id
        setCustomer({ ...customer, isNew: false, id })
      }
      // Share the discount across guests by price, then work out what each guest still owes
      const shares = guests.map((g, i) => {
        const gt = gTotals[i]
        const d = apptTotal > 0 ? r2(disc * gt / apptTotal) : 0
        return { ...g, total: gt, disc: d, newTotal: r2(gt - d), owed: Math.max(0, r2(gt - d - g.paid)), got: 0, rows: [] }
      })
      const fix = r2(disc - shares.reduce((t, s) => t + s.disc, 0))   // rounding cents go to the first guest
      if (fix && shares.length) { shares[0].disc = r2(shares[0].disc + fix); shares[0].newTotal = r2(shares[0].total - shares[0].disc); shares[0].owed = Math.max(0, r2(shares[0].newTotal - shares[0].paid)) }
      // Gift vouchers bought today are paid after the treatments
      const vShares = vouchers.map(v => ({ v, owed: r2(v.price), got: 0, rows: [] }))
      const pShare = walkIn && extraSvc.length ? { owed: r2(productTotal), got: 0, rows: [] } : null
      const all = [...shares, ...(pShare ? [pShare] : []), ...vShares]
      // Put each payment against the guests (then vouchers) still owing, in order
      for (const p of pays) {
        let left = p.amount
        for (const s of all) {
          if (left <= 0) break
          const take = r2(Math.min(left, s.owed - s.got))
          if (take <= 0) continue
          s.rows.push({ ...p, amount: take }); s.got = r2(s.got + take); left = r2(left - take)
        }
        if (left > 0 && all.length) all[all.length - 1].rows.push({ ...p, amount: left })
      }
      // Walk-in product sale: its own invoice and payments
      if (pShare) {
        const names = extraSvc.map(e => e.name).join(', ')
        const { data: pinv, error: piErr } = await supabase.from('invoices').insert({
          client_id: saleClientId, subtotal: r2(productTotal), total: r2(productTotal), amount_paid: r2(pShare.rows.reduce((t, p) => t + p.amount, 0)),
          status: 'paid', paid_at: new Date().toISOString(), notes: `Product sale: ${names}${buyerName ? ' — ' + buyerName : ''}`,
        }).select('id').single()
        if (piErr) throw piErr
        if (pShare.rows.length) {
          const rows = pShare.rows.map(p => ({ invoice_id: pinv.id, amount: p.amount, method: p.method, reference: `Product sale: ${names}`.slice(0, 200), location_id: saleLoc }))
          let { error: pErr } = await supabase.from('payments').insert(rows)
          if (pErr && /location_id/.test(pErr.message)) ({ error: pErr } = await supabase.from('payments').insert(rows.map(({ location_id, ...r }) => r)))
          if (pErr) throw pErr
        }
      }
      // Extra treatments, add-ons and products go on the first guest's booking
      if (extraSvc.length && !walkIn) {
        const start = (guests[0].items || []).length
        const { error: xErr } = await supabase.from('appointment_services').insert(extraSvc.map((e, i) => ({
          appointment_id: guests[0].a.id, service_name: e.kind === 'addon' ? `Add-on: ${e.name}` : e.kind === 'product' ? `Product: ${e.name}` : e.name,
          duration_mins: e.duration || 0, price: r2(e.price), sort_order: start + i,
        })))
        if (xErr) throw xErr
      }
      for (const s of shares) {
        let { data: inv } = await supabase.from('invoices').select('id').eq('appointment_id', s.a.id).order('issued_at', { ascending: true }).limit(1).maybeSingle()
        if (!inv) {
          const { data: ni, error: iErr } = await supabase.from('invoices').insert({ appointment_id: s.a.id, client_id: s.a.client_id, subtotal: s.total, total: s.total, amount_paid: s.paid, status: 'unpaid' }).select('id').single()
          if (iErr) throw iErr
          inv = ni
        }
        if (s.rows.length) {
          const ref = (p) => (p.code ? `Gift card ${p.code}` : 'Checkout') + (shares.length > 1 ? ' (couples)' : '')
          const rows = s.rows.map(p => ({ invoice_id: inv.id, amount: p.amount, method: p.method, reference: ref(p), location_id: s.a.location_id }))
          let { error: pErr } = await supabase.from('payments').insert(rows)
          if (pErr && /location_id/.test(pErr.message)) ({ error: pErr } = await supabase.from('payments').insert(rows.map(({ location_id, ...r }) => r)))
          if (pErr) throw pErr
        }
        const newPaid = r2(s.paid + s.rows.reduce((t, p) => t + p.amount, 0))
        const fullyPaid = newPaid >= s.newTotal - 0.005
        const { error: invErr } = await supabase.from('invoices').update({
          discount: s.disc, total: s.newTotal, amount_paid: newPaid,
          status: fullyPaid ? 'paid' : 'unpaid', paid_at: fullyPaid ? new Date().toISOString() : null,
        }).eq('id', inv.id)
        if (invErr) throw invErr
        const { error: aErr } = await supabase.from('appointments').update({ total_price: s.newTotal, deposit_paid: newPaid, status: 'completed' }).eq('id', s.a.id)
        if (aErr) throw aErr
      }
      for (const p of pays.filter(x => x.giftId)) {
        const { data: gc } = await supabase.from('gift_cards').select('remaining').eq('id', p.giftId).single()
        const remaining = Math.max(0, Number(gc.remaining) - p.amount)
        await supabase.from('gift_cards').update({ remaining, is_active: remaining > 0 }).eq('id', p.giftId)
      }
      // Gift vouchers: create each card, with its own invoice and payments (so Reports and End of day match)
      const sold = []
      for (const vs of vShares) {
        const v = vs.v, code = await genGiftCode()
        const expires = new Date(); expires.setFullYear(expires.getFullYear() + 3)
        const { error: gErr } = await supabase.from('gift_cards').insert({
          code, amount: r2(v.price), remaining: r2(v.price), recipient_name: v.to || 'Gift voucher', recipient_email: v.email || null,
          purchaser_name: v.from || buyerName || null, notes: `${v.service ? `Service gift card: ${v.service}. ` : ''}Sold ${walkIn ? 'over the counter' : 'at checkout'}${buyerName ? ' to ' + buyerName : ''}`,
          expires_at: expires.toISOString().slice(0, 10), is_active: true,
        })
        if (gErr) throw gErr
        const { data: vinv, error: viErr } = await supabase.from('invoices').insert({
          client_id: saleClientId, subtotal: r2(v.price), total: r2(v.price), amount_paid: r2(vs.rows.reduce((t, p) => t + p.amount, 0)),
          status: 'paid', paid_at: new Date().toISOString(), notes: `Gift card sale ${code}${v.from || buyerName ? ' — ' + (v.from || buyerName) : ''}`,
        }).select('id').single()
        if (viErr) throw viErr
        if (vs.rows.length) {
          const rows = vs.rows.map(p => ({ invoice_id: vinv.id, amount: p.amount, method: p.method, reference: `Gift card sale ${code}`, location_id: saleLoc }))
          let { error: pErr } = await supabase.from('payments').insert(rows)
          if (pErr && /location_id/.test(pErr.message)) ({ error: pErr } = await supabase.from('payments').insert(rows.map(({ location_id, ...r }) => r)))
          if (pErr) throw pErr
        }
        sold.push({ code, amount: v.price, to: v.to, service: v.service, expires: expires.toLocaleDateString('en-AU', { day: 'numeric', month: 'long', year: 'numeric' }) })
      }
      if (sold.length) setSoldCards(sold)
      else onDone()
    } catch (e) { setError(`Something went wrong: ${e?.message || 'unknown error'}`) }
    finally { setSaving(false) }
  }

  if (soldCards) return (
    <div style={S.modalOverlay}>
      <div style={{ ...S.modal, maxWidth: 440, textAlign: 'center' }}>
        <div style={{ fontSize: 34 }}>🎁</div>
        <h3 style={{ margin: '6px 0 4px', fontSize: 22, fontWeight: 700, color: WALNUT, fontFamily: "'Cormorant Garamond', Georgia, serif" }}>Checkout complete</h3>
        <div style={{ fontSize: 14, color: SAGE, marginBottom: 16 }}>Write {soldCards.length > 1 ? 'these codes' : 'this code'} on the gift voucher:</div>
        {soldCards.map(c => (
          <div key={c.code} style={{ background: CREAM, borderRadius: 10, padding: '14px 12px', marginBottom: 10 }}>
            <div style={{ fontFamily: 'monospace', fontSize: 22, fontWeight: 700, color: WALNUT, letterSpacing: 1 }}>{c.code}</div>
            {c.service && <div style={{ fontSize: 15, color: WALNUT, marginTop: 4 }}>{c.service}</div>}
            <div style={{ fontSize: 13, color: SAGE, marginTop: 4 }}>{cmoney(c.amount)}{c.to ? ` · for ${c.to}` : ''} · valid until {c.expires}</div>
          </div>
        ))}
        <div style={{ fontSize: 12, color: SAGE, marginBottom: 14 }}>You'll also find {soldCards.length > 1 ? 'them' : 'it'} under Gift cards.</div>
        <button style={{ ...S.primaryBtn, width: '100%' }} onClick={onDone}>Done</button>
      </div>
    </div>
  )

  const row = (label, value, opts = {}) => (
    <div style={{ display: 'flex', justifyContent: 'space-between', padding: '7px 0', fontSize: opts.big ? 16 : 14, fontWeight: opts.big ? 700 : 400, color: opts.color || WALNUT }}>
      <span>{label}</span><span>{value}</span>
    </div>
  )

  return (
    <div style={S.modalOverlay}>
      <div style={{ ...S.modal, maxWidth: 460, maxHeight: '92vh', overflowY: 'auto' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
          <h3 style={{ margin: 0, fontSize: 20, fontWeight: 700, color: WALNUT, fontFamily: "'Cormorant Garamond', Georgia, serif" }}>{walkIn ? 'New sale' : guests.length > 1 ? 'Checkout — couples' : 'Checkout'}</h3>
          <button style={S.modalClose} onClick={onBack}>✕</button>
        </div>
        {walkIn
          ? <ClientPicker value={customer} onChange={setCustomer} />
          : <div style={{ fontSize: 14, color: SAGE, marginBottom: 14 }}>{guests.map(g => g.name).join(' & ')}</div>}

        <div style={{ borderTop: `1px solid ${BORDER}`, borderBottom: `1px solid ${BORDER}`, padding: '6px 0' }}>
          {guests.map((g, gi) => (
            <div key={g.a.id} style={{ paddingTop: gi ? 8 : 0 }}>
              {guests.length > 1 && <div style={{ fontSize: 12, color: SAGE, textTransform: 'uppercase', letterSpacing: 0.8, paddingTop: 4 }}>{g.name}</div>}
              {g.items.map((x, k) => <div key={k}>{row(x.service_name, cmoney(x.price))}</div>)}
              {g.items.length === 0 && row('Appointment', cmoney(g.total))}
              {gi === 0 && !walkIn && extraSvc.map(e => (
                <div key={e.key} style={{ display: 'flex', justifyContent: 'space-between', padding: '7px 0', fontSize: 14, color: WALNUT }}>
                  <span>{e.kind === 'addon' ? 'Add-on: ' : e.kind === 'product' ? 'Product: ' : ''}{e.name} <button onClick={() => setExtras(x => x.filter(y => y.key !== e.key))} style={{ border: 'none', background: 'none', color: '#c0392b', cursor: 'pointer', fontSize: 12 }}>remove</button></span>
                  <span>{cmoney(e.price)}</span>
                </div>
              ))}
            </div>
          ))}
          {vouchers.map(e => (
            <div key={e.key} style={{ display: 'flex', justifyContent: 'space-between', padding: '7px 0', fontSize: 14, color: WALNUT }}>
              <span>🎁 Gift voucher{e.service ? ` — ${e.service}` : ''}{e.to ? ` for ${e.to}` : ''} <button onClick={() => setExtras(x => x.filter(y => y.key !== e.key))} style={{ border: 'none', background: 'none', color: '#c0392b', cursor: 'pointer', fontSize: 12 }}>remove</button></span>
              <span>{cmoney(e.price)}</span>
            </div>
          ))}
          {walkIn && extraSvc.map(e => (
            <div key={e.key} style={{ display: 'flex', justifyContent: 'space-between', padding: '7px 0', fontSize: 14, color: WALNUT }}>
              <span>Product: {e.name} <button onClick={() => setExtras(x => x.filter(y => y.key !== e.key))} style={{ border: 'none', background: 'none', color: '#c0392b', cursor: 'pointer', fontSize: 12 }}>remove</button></span>
              <span>{cmoney(e.price)}</span>
            </div>
          ))}
          {walkIn && extras.length === 0 && !adding && <div style={{ fontSize: 13, color: SAGE, padding: '6px 0' }}>Add a gift voucher or product to start.</div>}
          <AddCheckoutItem walkIn={walkIn} open={adding} setOpen={setAdding} onAdd={(e) => { setExtras(x => [...x, { ...e, key: Date.now() + Math.random() }]); setAdding(null) }} />
        </div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '8px 0', fontSize: 14, color: WALNUT }}>
          <span>Discount ($)</span>
          <input style={{ ...S.input, width: 110, textAlign: 'right', margin: 0 }} inputMode="decimal" value={discount} onChange={e => setDiscount(e.target.value)} placeholder="0.00" />
        </div>
        {row('Total', cmoney(total - disc), { big: true })}
        {alreadyPaid > 0 && row('Already paid (deposit)', `− ${cmoney(alreadyPaid)}`, { color: SAGE })}
        {pays.map((p, k) => (
          <div key={k} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '5px 0', fontSize: 14, color: SAGE }}>
            <span>{PAY_METHODS.find(m => m[0] === p.method)?.[1]}{p.code ? ` ${p.code} (${cmoney(p.giftLeft)} left after)` : ''}{p.tendered > p.amount ? ` — given ${cmoney(p.tendered)}` : ''}</span>
            <span>− {cmoney(p.amount)} <button onClick={() => { setPays(ps => ps.filter((_, j) => j !== k)); if (p.tendered > p.amount) setChange(c => Math.max(0, r2(c - (p.tendered - p.amount)))) }} style={{ border: 'none', background: 'none', color: '#c0392b', cursor: 'pointer', fontSize: 13 }}>remove</button></span>
          </div>
        ))}
        {row('To pay', cmoney(toPay), { big: true, color: toPay > 0 ? GOLD : SAGE })}

        {toPay > 0 && (
          <div style={{ background: CREAM, borderRadius: 10, padding: 14, marginTop: 10 }}>
            <label style={{ fontSize: 12, color: SAGE, display: 'block', marginBottom: 4 }}>Amount (for cash, type what the client hands you)</label>
            <input style={{ ...S.input, margin: '0 0 10px', fontSize: 18, fontWeight: 700, textAlign: 'right' }} inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} />
            {Number(amount) > toPay && toPay > 0 && <div style={{ fontSize: 13, color: WALNUT, margin: '-4px 0 10px' }}>Cash: change will be <b>{cmoney(Number(amount) - toPay)}</b></div>}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
              {[['card', 'EFTPOS'], ['cash', 'Cash'], ['bank_transfer', 'Bank transfer'], ['gift_card', 'Gift card']].map(([m, label]) => (
                <button key={m} disabled={saving} onClick={() => { if (m === 'gift_card') { setMethod('gift_card') } else { setMethod(m); addPayment(m) } }}
                  style={{ padding: '12px 8px', borderRadius: 8, border: `1.5px solid ${m === 'gift_card' && method === 'gift_card' ? WALNUT : BORDER}`, background: WHITE, color: WALNUT, cursor: 'pointer', fontSize: 14, fontWeight: 600, fontFamily: 'inherit' }}>{label}</button>
              ))}
            </div>
            {method === 'gift_card' && (
              <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
                <input style={{ ...S.input, flex: 1, margin: 0 }} value={code} onChange={e => setCode(e.target.value)} placeholder="Gift card code" />
                <button style={{ ...S.primaryBtn, padding: '8px 16px', fontSize: 13 }} onClick={() => addPayment('gift_card')}>Use gift card</button>
              </div>
            )}
            <div style={{ fontSize: 12, color: SAGE, marginTop: 8 }}>Put card payments through the EFTPOS machine first, then tap EFTPOS. If the amount covers the bill, checkout completes straight away. To split, change the amount before tapping.{guests.length > 1 ? ' One payment can cover both guests.' : ''}</div>
          </div>
        )}

        {change > 0 && (
          <div style={{ marginTop: 12, padding: '14px 16px', borderRadius: 10, background: WALNUT, color: WHITE, textAlign: 'center' }}>
            <div style={{ fontSize: 13, opacity: 0.8 }}>Give the client change of</div>
            <div style={{ fontSize: 30, fontWeight: 700 }}>{cmoney(change)}</div>
          </div>
        )}
        {error && <div style={{ color: '#c0392b', fontSize: 13, marginTop: 10, padding: '8px 12px', background: '#fdf0ee', borderRadius: 8 }}>{error}</div>}
        <div style={{ display: 'flex', gap: 10, marginTop: 18 }}>
          <button style={{ ...S.ghostBtn, flex: 1 }} onClick={onBack} disabled={saving}>Back</button>
          <button style={{ ...S.primaryBtn, flex: 2, opacity: saving || toPay > 0 || (walkIn && !extras.length) ? 0.5 : 1 }} onClick={() => complete()} disabled={saving || toPay > 0 || (walkIn && !extras.length)}>
            {saving ? 'Saving…' : toPay > 0 ? `${cmoney(toPay)} still to pay` : change > 0 ? 'Change given — complete checkout' : walkIn ? 'Complete sale' : guests.length > 1 ? 'Complete checkout for both' : 'Complete checkout'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Reports ──────────────────────────────────────────────────────────────────
const PAY_LABELS = { stripe: 'Online card (Stripe)', card: 'Card (EFTPOS)', cash: 'Cash', gift_card: 'Gift card', bank_transfer: 'Bank transfer', credit: 'Deposit / credit (Zenoti)' }
const ymd = (d) => d.toLocaleDateString('en-CA')
const rMoney = (n) => `$${Number(n || 0).toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

function rangeFor(preset) {
  const t = new Date(); const y = t.getFullYear(), m = t.getMonth()
  const monday = new Date(t); monday.setDate(t.getDate() - ((t.getDay() + 6) % 7))
  switch (preset) {
    case 'today': return [ymd(t), ymd(t)]
    case 'yesterday': { const d = new Date(t); d.setDate(t.getDate() - 1); return [ymd(d), ymd(d)] }
    case 'week': { const e = new Date(monday); e.setDate(monday.getDate() + 6); return [ymd(monday), ymd(e)] }
    case 'lastweek': { const s = new Date(monday); s.setDate(monday.getDate() - 7); const e = new Date(monday); e.setDate(monday.getDate() - 1); return [ymd(s), ymd(e)] }
    case 'month': return [ymd(new Date(y, m, 1)), ymd(new Date(y, m + 1, 0))]
    case 'lastmonth': return [ymd(new Date(y, m - 1, 1)), ymd(new Date(y, m, 0))]
    case 'year': return [ymd(new Date(y, 0, 1)), ymd(new Date(y, 11, 31))]
    default: return null
  }
}

async function fetchAll(build) {
  const out = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build().range(from, from + 999)
    if (error) throw error
    out.push(...(data || []))
    if (!data || data.length < 1000) return out
  }
}

function downloadCsv(name, header, rows) {
  const esc = (v) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s }
  const csv = [header, ...rows].map(r => r.map(esc).join(',')).join('\n')
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }))
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}

function ReportTable({ title, header, rows, csvName, note }) {
  return (
    <div style={S.adminCard}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
        <h3 style={{ ...S.adminCardTitle, margin: 0 }}>{title}</h3>
        {rows.length > 0 && <button style={S.adminSmBtn} onClick={() => downloadCsv(csvName, header, rows)}>Download (Excel)</button>}
      </div>
      {note && <div style={{ fontSize: 12, color: SAGE, marginBottom: 8 }}>{note}</div>}
      {rows.length === 0 ? <div style={{ fontSize: 14, color: SAGE, padding: '8px 0' }}>Nothing in this period.</div> : (
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14, color: WALNUT }}>
            <thead><tr>{header.map((h, i) => <th key={i} style={{ textAlign: i ? 'right' : 'left', padding: '8px 6px', borderBottom: `1.5px solid ${BORDER}`, fontSize: 12, color: SAGE, fontWeight: 600, whiteSpace: 'nowrap' }}>{h}</th>)}</tr></thead>
            <tbody>{rows.map((r, k) => (
              <tr key={k} style={{ fontWeight: r.total ? 700 : 400 }}>{r.map((c, i) => <td key={i} style={{ textAlign: i ? 'right' : 'left', padding: '8px 6px', borderBottom: `1px solid ${BORDER}`, whiteSpace: i ? 'nowrap' : 'normal' }}>{c}</td>)}</tr>
            ))}</tbody>
          </table>
        </div>
      )}
    </div>
  )
}

function AdminReports({ staff }) {
  const [preset, setPreset] = useState('month')
  const [[from, to], setRange] = useState(() => rangeFor('month'))
  const [loc, setLoc] = useState('all')
  const [tab, setTab] = useState('summary')
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const pick = (p) => { setPreset(p); const r = rangeFor(p); if (r) setRange(r) }

  useEffect(() => {
    if (!supabase || !from || !to || from > to) return
    let stop = false
    setLoading(true); setError('')
    const startISO = new Date(`${from}T00:00:00${melOffset(from)}`).toISOString()
    const endISO = new Date(`${to}T23:59:59${melOffset(to)}`).toISOString()
    ;(async () => {
      try {
        const appts = (await fetchAll(() => supabase.from('appointments')
          .select('id, start_time, end_time, duration_mins, staff_id, location_id, total_price, deposit_paid, status, booked_online, client_id, staff_notes, appointment_services(service_name, price)')
          .gte('start_time', startISO).lte('start_time', endISO).order('start_time')))
          .filter(a => !isBusy(a))
        const pays = await fetchPaymentsBetween(startISO, endISO)
        // Returning clients: anyone with an earlier visit
        const ids = [...new Set(appts.filter(a => a.client_id && !['cancelled'].includes(a.status)).map(a => a.client_id))]
        const seenBefore = new Set()
        for (let i = 0; i < ids.length; i += 150) {
          const { data: prev } = await supabase.from('appointments').select('client_id').in('client_id', ids.slice(i, i + 150)).lt('start_time', startISO).neq('status', 'cancelled')
          ;(prev || []).forEach(p => seenBefore.add(p.client_id))
        }
        const gcs = await fetchAll(() => supabase.from('gift_cards').select('*').order('code'))
        if (!stop) setData({ appts, pays, ids, seenBefore, gcs, startISO, endISO })
      } catch (e) { if (!stop) setError(e?.message || 'Could not load the report.') }
      finally { if (!stop) setLoading(false) }
    })()
    return () => { stop = true }
  }, [from, to])

  const byLoc = (l) => loc === 'all' || l === loc
  const appts = (data?.appts || []).filter(a => byLoc(a.location_id))
  const pays = (data?.pays || []).filter(p => byLoc(payLocation(p)))
  const live = appts.filter(a => !['cancelled', 'no_show'].includes(a.status))
  const cnt = (st) => appts.filter(a => a.status === st).length
  const value = live.reduce((t, a) => t + Number(a.total_price || 0), 0)
  const taken = pays.reduce((t, p) => t + Number(p.amount || 0), 0)
  const owing = live.filter(a => a.status !== 'completed').reduce((t, a) => t + Math.max(0, Number(a.total_price || 0) - Number(a.deposit_paid || 0)), 0)
  const clientIds = [...new Set(live.filter(a => a.client_id).map(a => a.client_id))]
  const newClients = clientIds.filter(id => !data?.seenBefore.has(id)).length
  const fname = (k) => `vihara-${k}-${from}-to-${to}${loc === 'all' ? '' : '-' + (LOC_CHOICES.find(l => l[0] === loc)?.[1] || '')}.csv`

  const tile = (label, val, sub) => (
    <div style={{ flex: '1 1 160px', background: WHITE, border: `1px solid ${BORDER}`, borderRadius: 10, padding: '14px 16px' }}>
      <div style={{ fontSize: 12, color: SAGE, textTransform: 'uppercase', letterSpacing: 0.8 }}>{label}</div>
      <div style={{ fontSize: 24, fontWeight: 700, color: WALNUT, marginTop: 4 }}>{val}</div>
      {sub && <div style={{ fontSize: 12, color: SAGE, marginTop: 2 }}>{sub}</div>}
    </div>
  )

  // Tables
  const payRows = Object.entries(pays.reduce((m, p) => { const k = p.method || 'other'; m[k] = m[k] || [0, 0]; m[k][0]++; m[k][1] += Number(p.amount); return m }, {}))
    .sort((a, b) => b[1][1] - a[1][1]).map(([k, [n, amt]]) => [PAY_LABELS[k] || k, n, rMoney(amt)])
  if (payRows.length) payRows.push(Object.assign(['Total', pays.length, rMoney(taken)], { total: true }))

  const staffRows = staff.map(s => {
    const mine = appts.filter(a => a.staff_id === s.id)
    const ok = mine.filter(a => !['cancelled', 'no_show'].includes(a.status))
    const hrs = ok.reduce((t, a) => t + (Number(a.duration_mins) || 0), 0) / 60
    const val = ok.reduce((t, a) => t + Number(a.total_price || 0), 0)
    return [s.name, ok.length, mine.filter(a => a.status === 'completed').length, mine.filter(a => a.status === 'cancelled').length, mine.filter(a => a.status === 'no_show').length, hrs.toFixed(1), rMoney(val), ok.length ? rMoney(val / ok.length) : '—']
  }).filter(r => r[1] || r[3] || r[4])

  const svcMap = {}
  live.forEach(a => (a.appointment_services || []).forEach(x => {
    const k = x.service_name || 'Unknown'
    svcMap[k] = svcMap[k] || [0, 0]; svcMap[k][0]++; svcMap[k][1] += Number(x.price || 0)
  }))
  const svcEntries = Object.entries(svcMap).sort((a, b) => b[1][1] - a[1][1])
  const svcRows = svcEntries.filter(([k]) => !k.startsWith('Add-on: ') && !k.startsWith('Product: ')).map(([k, [n, v]]) => [k, n, rMoney(v)])
  const productRows = svcEntries.filter(([k]) => k.startsWith('Product: ')).map(([k, [n, v]]) => [k.replace('Product: ', ''), n, rMoney(v)])
  const addonRows = svcEntries.filter(([k]) => k.startsWith('Add-on: ')).map(([k, [n, v]]) => [k.replace('Add-on: ', ''), n, rMoney(v)])

  const dayMap = {}
  live.forEach(a => { const d = ymd(new Date(a.start_time)); dayMap[d] = dayMap[d] || [0, 0]; dayMap[d][0]++; dayMap[d][1] += Number(a.total_price || 0) })
  const payDay = {}
  pays.forEach(p => { const d = ymd(new Date(p.paid_at)); payDay[d] = (payDay[d] || 0) + Number(p.amount) })
  const dayRows = [...new Set([...Object.keys(dayMap), ...Object.keys(payDay)])].sort().map(d => [
    new Date(`${d}T12:00:00`).toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short' }), dayMap[d]?.[0] || 0, rMoney(dayMap[d]?.[1] || 0), rMoney(payDay[d] || 0)])

  const staffName = (id) => staff.find(s => s.id === id)?.name || ''
  const apptRows = appts.map(a => {
    const st = new Date(a.start_time)
    return [st.toLocaleDateString('en-AU', { day: 'numeric', month: 'short' }) + ' ' + fmtTime(st.getHours(), st.getMinutes()),
      staffName(a.staff_id), (a.appointment_services || []).map(x => x.service_name).join(', '),
      { confirmed: 'Confirmed', pencilled: 'Pencilled', completed: 'Completed', cancelled: 'Cancelled', no_show: 'Did not show', pending: 'Check' }[a.status] || a.status,
      a.booked_online ? 'Online' : 'Staff', rMoney(a.total_price), rMoney(a.deposit_paid)]
  })

  // Gift cards
  const allGcs = data?.gcs || []
  const isImported = (g) => /^(Imported from Zenoti|Zenoti prepaid card)/.test(g.notes || '')
  const soldGcs = allGcs.filter(g => !isImported(g) && g.created_at && g.created_at >= (data?.startISO || '') && g.created_at <= (data?.endISO || ''))
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
  const soldValue = soldGcs.reduce((t, g) => t + Number(g.amount || 0), 0)
  const redeemed = pays.filter(p => p.method === 'gift_card')
  const redeemedValue = redeemed.reduce((t, p) => t + Number(p.amount || 0), 0)
  const todayStr = ymd(new Date())
  const in60 = (() => { const d = new Date(); d.setDate(d.getDate() + 60); return ymd(d) })()
  const openGcs = allGcs.filter(g => g.is_active !== false && Number(g.remaining) > 0 && !(g.expires_at && g.expires_at.slice(0, 10) < todayStr))
  const expiringGcs = openGcs.filter(g => g.expires_at && g.expires_at.slice(0, 10) <= in60)
  const expiredGcs = allGcs.filter(g => Number(g.remaining) > 0 && g.expires_at && g.expires_at.slice(0, 10) < todayStr)
  const gcSum = (list) => list.reduce((t, g) => t + Number(g.remaining || 0), 0)
  const gcDate = (d) => d ? new Date(d).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' }) : '—'
  const gcKind = (g) => /^Zenoti prepaid card/.test(g.notes || '') ? 'Credit (Zenoti)' : isImported(g) ? 'Gift card (Zenoti)' : 'Gift card'
  const soldRows = soldGcs.map(g => [gcDate(g.created_at), g.code, g.purchaser_name || '—', g.recipient_name || '—', rMoney(g.amount), rMoney(g.remaining)])
  if (soldRows.length) soldRows.push(Object.assign(['Total', `${soldGcs.length} cards`, '', '', rMoney(soldValue), rMoney(gcSum(soldGcs))], { total: true }))
  const redeemRows = redeemed.slice().sort((a, b) => (a.paid_at || '').localeCompare(b.paid_at || '')).map(p => [gcDate(p.paid_at), (p.reference || 'Gift card').replace(/^Gift card /, ''), rMoney(p.amount)])
  if (redeemRows.length) redeemRows.push(Object.assign(['Total', `${redeemed.length} uses`, rMoney(redeemedValue)], { total: true }))
  const balanceRows = openGcs.slice().sort((a, b) => (a.expires_at || '9999').localeCompare(b.expires_at || '9999'))
    .map(g => [g.code, g.recipient_name || g.purchaser_name || '—', gcKind(g), rMoney(g.amount), rMoney(g.remaining), g.expires_at ? gcDate(g.expires_at) : 'No expiry'])
  if (balanceRows.length) balanceRows.push(Object.assign(['Total', `${openGcs.length} cards`, '', '', rMoney(gcSum(openGcs)), ''], { total: true }))

  const tabs = [['summary', 'Summary'], ['payments', 'Payments'], ['giftcards', 'Gift cards'], ['staff', 'Staff'], ['services', 'Services'], ['days', 'By day'], ['appointments', 'Appointments list']]
  const chip = (on) => ({ padding: '7px 12px', borderRadius: 8, border: `1px solid ${on ? WALNUT : BORDER}`, background: on ? WALNUT : WHITE, color: on ? WHITE : WALNUT, cursor: 'pointer', fontSize: 13, fontFamily: 'inherit' })

  return (
    <div>
      <h2 style={S.adminPageTitle}>Reports</h2>
      <div style={{ ...S.adminCard, display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {[['today', 'Today'], ['yesterday', 'Yesterday'], ['week', 'This week'], ['lastweek', 'Last week'], ['month', 'This month'], ['lastmonth', 'Last month'], ['year', 'This year']].map(([k, l]) =>
            <button key={k} style={chip(preset === k)} onClick={() => pick(k)}>{l}</button>)}
        </div>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', fontSize: 13, color: WALNUT }}>
          From <input type="date" style={{ ...S.input, width: 160, margin: 0 }} value={from} onChange={e => { setPreset('custom'); setRange([e.target.value, to]) }} />
          to <input type="date" style={{ ...S.input, width: 160, margin: 0 }} value={to} onChange={e => { setPreset('custom'); setRange([from, e.target.value]) }} />
          <span style={{ marginLeft: 8 }}>Location</span>
          {[['all', 'Both'], ...LOC_CHOICES].map(([id, l]) => <button key={id} style={chip(loc === id)} onClick={() => setLoc(id)}>{l}</button>)}
          {loading && <span style={{ color: SAGE }}>Loading…</span>}
        </div>
      </div>
      {error && <div style={{ color: '#c0392b', fontSize: 13, marginBottom: 12 }}>{error}</div>}

      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', margin: '4px 0 14px' }}>
        {tabs.map(([k, l]) => <button key={k} style={chip(tab === k)} onClick={() => setTab(k)}>{l}</button>)}
      </div>

      {data && tab === 'summary' && (<>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 14 }}>
          {tile('Appointments', live.length, `${cnt('completed')} completed`)}
          {tile('Value booked', rMoney(value), live.length ? `${rMoney(value / live.length)} average` : '')}
          {tile('Payments taken', rMoney(taken), 'in this period, all methods')}
          {tile('Still to pay', rMoney(owing), 'on upcoming / open bookings')}
        </div>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 14 }}>
          {tile('Clients', clientIds.length, `${newClients} new · ${clientIds.length - newClients} returning`)}
          {tile('Booked online', live.filter(a => a.booked_online).length, `${live.filter(a => !a.booked_online).length} by staff`)}
          {tile('Cancelled', cnt('cancelled'), `${cnt('no_show')} did not show`)}
          {tile('Gift cards', rMoney(soldValue), `sold · ${rMoney(redeemedValue)} redeemed · ${rMoney(gcSum(openGcs))} outstanding`)}
        </div>
      </>)}
      {data && tab === 'giftcards' && (<>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 14 }}>
          {tile('Sold', rMoney(soldValue), `${soldGcs.length} gift cards in this period`)}
          {tile('Redeemed', rMoney(redeemedValue), `${redeemed.length} uses in this period`)}
          {tile('Outstanding today', rMoney(gcSum(openGcs)), `${openGcs.length} cards with money left`)}
          {tile('Expiring in 60 days', rMoney(gcSum(expiringGcs)), `${expiringGcs.length} cards`)}
        </div>
        <ReportTable title="Gift cards sold" header={['Date', 'Code', 'Bought by', 'For', 'Value', 'Left']} rows={soldRows} csvName={fname('gift-cards-sold')}
          note="Gift cards created in the new system in this period. Cards brought across from Zenoti count in the balance below, not as sales." />
        <ReportTable title="Gift cards redeemed" header={['Date', 'Card', 'Amount used']} rows={redeemRows} csvName={fname('gift-cards-redeemed')}
          note={loc === 'all' ? 'Gift card payments at checkout and on online bookings.' : 'Gift card payments on bookings at this location.'} />
        <ReportTable title="Outstanding balances (today)" header={['Code', 'Holder', 'Type', 'Value', 'Left', 'Expires']} rows={balanceRows} csvName={`vihara-gift-card-balances-${todayStr}.csv`}
          note="Every gift card and credit with money still on it, soonest expiry first. This is your gift card liability — it doesn't change with the dates or location chosen above." />
        {expiredGcs.length > 0 && <div style={{ fontSize: 13, color: SAGE, margin: '-6px 0 14px' }}>{expiredGcs.length} expired cards still have {rMoney(gcSum(expiredGcs))} on them (not counted above).</div>}
      </>)}
      {data && tab === 'payments' && <ReportTable title="Payments by method" header={['Method', 'Payments', 'Amount']} rows={payRows} csvName={fname('payments')}
        note="Money received in this period (by payment date). Online deposits are recorded from 5 Dec 2026; test bookings before then won't show here." />}
      {data && tab === 'staff' && <ReportTable title="Staff performance" header={['Therapist', 'Appts', 'Completed', 'Cancelled', 'No-shows', 'Hours', 'Value', 'Average']} rows={staffRows} csvName={fname('staff')} />}
      {data && tab === 'services' && (<>
        <ReportTable title="Treatments" header={['Treatment', 'Booked', 'Value']} rows={svcRows} csvName={fname('treatments')} />
        <ReportTable title="Add-ons" header={['Add-on', 'Booked', 'Value']} rows={addonRows} csvName={fname('addons')} />
        <ReportTable title="Products" header={['Product', 'Sold', 'Value']} rows={productRows} csvName={fname('products')} />
      </>)}
      {data && tab === 'days' && <ReportTable title="By day" header={['Day', 'Appointments', 'Value booked', 'Payments taken']} rows={dayRows} csvName={fname('by-day')} />}
      {data && tab === 'appointments' && <ReportTable title="Appointments" header={['When', 'Therapist', 'Treatment', 'Status', 'Booked', 'Total', 'Paid']} rows={apptRows} csvName={fname('appointments')} note="Client names aren't included, so this list is safe to share." />}
    </div>
  )
}

// ── End of day (balance the EFTPOS machine and cash drawer) ───────────────────
async function fetchPaymentsBetween(startISO, endISO) {
  const sel = 'amount, method, reference, paid_at, location_id, invoices(notes, appointment_id, clients(first_name, last_name), appointments(location_id, start_time))'
  try {
    return await fetchAll(() => supabase.from('payments').select(sel).gte('paid_at', startISO).lte('paid_at', endISO).order('paid_at'))
  } catch (e) {
    if (!/location_id/.test(e?.message || '')) throw e
    // Before the end-of-day database update has been run
    return await fetchAll(() => supabase.from('payments').select(sel.replace('location_id, ', '')).gte('paid_at', startISO).lte('paid_at', endISO).order('paid_at'))
  }
}
const payLocation = (p) => p.location_id || p.invoices?.appointments?.location_id || null

function AdminEndOfDay({ staff }) {
  const [date, setDate] = useState(() => ymd(new Date()))
  const [loc, setLoc] = useState(() => { try { return localStorage.getItem('vihara-eod-loc') || LOC_CHOICES[0][0] } catch { return LOC_CHOICES[0][0] } })
  const [pays, setPays] = useState([])
  const [open, setOpen] = useState([])        // appointments not checked out yet
  const [existing, setExisting] = useState(null)
  const [history, setHistory] = useState([])
  const [eftpos, setEftpos] = useState('')
  const [cashFloat, setCashFloat] = useState(() => { try { return localStorage.getItem('vihara-eod-float') || '' } catch { return '' } })
  const [cashCounted, setCashCounted] = useState('')
  const [notes, setNotes] = useState('')
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [msg, setMsg] = useState('')
  const [err, setErr] = useState('')

  const load = async () => {
    if (!supabase) return
    setLoading(true); setErr(''); setMsg('')
    try { localStorage.setItem('vihara-eod-loc', loc) } catch {}
    const startISO = new Date(`${date}T00:00:00${melOffset(date)}`).toISOString()
    const endISO = new Date(`${date}T23:59:59${melOffset(date)}`).toISOString()
    try {
      const all = await fetchPaymentsBetween(startISO, endISO)
      // Payments with no location (e.g. older gift card sales) are shown under both locations
      setPays(all.filter(p => { const l = payLocation(p); return !l || l === loc }))
      const { data: appts } = await supabase.from('appointments')
        .select('id, start_time, status, client_id, staff_id, staff_notes, total_price, deposit_paid, clients(first_name, last_name)')
        .eq('location_id', loc).gte('start_time', startISO).lte('start_time', endISO).order('start_time')
      setOpen((appts || []).filter(a => !isBusy(a) && !['completed', 'cancelled', 'no_show'].includes(a.status)))
      const { data: closes, error: cErr } = await supabase.from('day_closes').select('*').eq('location_id', loc).order('close_date', { ascending: false }).limit(14)
      if (cErr && /day_closes/.test(cErr.message)) setErr('The end-of-day table is missing — run the 2026-12-05 end-of-day SQL in Supabase first.')
      const mine = (closes || []).find(c => c.close_date === date) || null
      setHistory(closes || []); setExisting(mine)
      setEftpos(mine?.counted?.card != null ? String(mine.counted.card) : '')
      setCashCounted(mine?.counted?.cash_in_drawer != null ? String(mine.counted.cash_in_drawer) : '')
      if (mine?.cash_float != null) setCashFloat(String(mine.cash_float))
      setNotes(mine?.notes || '')
    } catch (e) { setErr(e?.message || 'Could not load the day.') }
    finally { setLoading(false) }
  }
  useEffect(() => { load() }, [date, loc])

  const sum = (m) => Math.round(pays.filter(p => p.method === m).reduce((t, p) => t + Number(p.amount || 0), 0) * 100) / 100
  const exp = { card: sum('card'), cash: sum('cash'), bank_transfer: sum('bank_transfer'), gift_card: sum('gift_card'), stripe: sum('stripe') }
  const num = (v) => v === '' || v == null ? null : Math.round(Number(v) * 100) / 100
  const cashTaken = num(cashCounted) == null ? null : Math.round((num(cashCounted) - (num(cashFloat) || 0)) * 100) / 100
  const diff = (counted, expected) => counted == null ? null : Math.round((counted - expected) * 100) / 100
  const dCard = diff(num(eftpos), exp.card), dCash = diff(cashTaken, exp.cash)
  const showDiff = (d) => d == null ? <span style={{ color: SAGE }}>—</span>
    : Math.abs(d) < 0.005 ? <span style={{ color: '#2e7d4f', fontWeight: 700 }}>✓ Balanced</span>
    : <span style={{ color: '#c0392b', fontWeight: 700 }}>{d > 0 ? 'Over' : 'Short'} {rMoney(Math.abs(d))}</span>

  const save = async () => {
    setErr(''); setMsg('')
    if (num(eftpos) == null || num(cashCounted) == null) { setErr('Please enter the EFTPOS total and the cash counted (0 if none).'); return }
    if ((dCard && Math.abs(dCard) >= 0.005 || dCash && Math.abs(dCash) >= 0.005) && !notes.trim()) { setErr("It doesn't balance — please add a note explaining the difference."); return }
    setSaving(true)
    try {
      try { localStorage.setItem('vihara-eod-float', cashFloat) } catch {}
      const { data: u } = await supabase.auth.getUser()
      const row = {
        close_date: date, location_id: loc, expected: exp,
        counted: { card: num(eftpos), cash_in_drawer: num(cashCounted), cash_taken: cashTaken, card_difference: dCard, cash_difference: dCash },
        cash_float: num(cashFloat), notes: notes.trim() || null, closed_by: u?.user?.email || null, created_at: new Date().toISOString(),
      }
      const { error } = await supabase.from('day_closes').upsert(row, { onConflict: 'close_date,location_id' })
      if (error) throw new Error(/day_closes/.test(error.message) ? 'The end-of-day table is missing — run the 2026-12-05 end-of-day SQL in Supabase first.' : error.message)
      setMsg('Saved. The day is balanced and recorded.')
      load()
    } catch (e) { setErr(e.message) }
    finally { setSaving(false) }
  }

  const who = (p) => {
    const c = p.invoices?.clients
    return c ? `${c.first_name || ''} ${c.last_name || ''}`.trim() : (p.invoices?.notes || p.reference || '—')
  }
  const cell = { padding: '10px 8px', borderBottom: `1px solid ${BORDER}`, fontSize: 14, color: WALNUT }
  const numIn = (v, set, ph) => <input style={{ ...S.input, width: 130, margin: 0, textAlign: 'right' }} inputMode="decimal" value={v} onChange={e => set(e.target.value)} placeholder={ph} />
  const chip = (on) => ({ padding: '7px 12px', borderRadius: 8, border: `1px solid ${on ? WALNUT : BORDER}`, background: on ? WALNUT : WHITE, color: on ? WHITE : WALNUT, cursor: 'pointer', fontSize: 13, fontFamily: 'inherit' })

  return (
    <div>
      <h2 style={S.adminPageTitle}>End of day</h2>
      <div style={{ ...S.adminCard, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <input type="date" style={{ ...S.input, width: 170, margin: 0 }} value={date} onChange={e => e.target.value && setDate(e.target.value)} />
        {LOC_CHOICES.map(([id, l]) => <button key={id} style={chip(loc === id)} onClick={() => setLoc(id)}>{l}</button>)}
        {loading && <span style={{ color: SAGE, fontSize: 13 }}>Loading…</span>}
        {existing && <span style={{ marginLeft: 'auto', fontSize: 13, color: '#2e7d4f' }}>✓ Closed{existing.closed_by ? ` by ${existing.closed_by}` : ''} {new Date(existing.created_at).toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit' })}</span>}
      </div>

      {open.length > 0 && (
        <div style={{ ...S.adminCard, borderColor: GOLD, background: CREAM }}>
          <div style={{ fontWeight: 700, color: WALNUT, marginBottom: 6 }}>⚠ {open.length} appointment{open.length > 1 ? 's' : ''} not checked out yet</div>
          <div style={{ fontSize: 13, color: WALNUT, lineHeight: 1.7 }}>
            {open.map(a => { const t = new Date(a.start_time); const c = a.clients; return (
              <div key={a.id}>{fmtTime(t.getHours(), t.getMinutes())} · {c ? `${c.first_name} ${c.last_name || ''}` : 'Guest'} · {staff.find(s => s.id === a.staff_id)?.name || ''} · to pay {rMoney(Math.max(0, Number(a.total_price) - Number(a.deposit_paid)))}</div>
            ) })}
          </div>
          <div style={{ fontSize: 12, color: SAGE, marginTop: 6 }}>Check these out on the calendar first (or mark Did not show), otherwise their payments won't be in the totals below.</div>
        </div>
      )}

      <div style={S.adminCard}>
        <h3 style={S.adminCardTitle}>Balance the till</h3>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr>{['', 'System says', 'You counted', ''].map((h, i) => <th key={i} style={{ ...cell, fontSize: 12, color: SAGE, fontWeight: 600, textAlign: i ? 'right' : 'left' }}>{h}</th>)}</tr></thead>
          <tbody>
            <tr>
              <td style={cell}><b>EFTPOS</b><div style={{ fontSize: 12, color: SAGE }}>Total from the machine's end-of-day (settlement) printout</div></td>
              <td style={{ ...cell, textAlign: 'right' }}>{rMoney(exp.card)}</td>
              <td style={{ ...cell, textAlign: 'right' }}>{numIn(eftpos, setEftpos, '0.00')}</td>
              <td style={{ ...cell, textAlign: 'right', width: 150 }}>{showDiff(dCard)}</td>
            </tr>
            <tr>
              <td style={cell}><b>Cash</b><div style={{ fontSize: 12, color: SAGE }}>Count everything in the drawer, then take off the float</div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 6, fontSize: 13 }}>Float {numIn(cashFloat, setCashFloat, '0.00')}</div></td>
              <td style={{ ...cell, textAlign: 'right' }}>{rMoney(exp.cash)}</td>
              <td style={{ ...cell, textAlign: 'right' }}>{numIn(cashCounted, setCashCounted, 'in drawer')}
                {cashTaken != null && <div style={{ fontSize: 12, color: SAGE, marginTop: 4 }}>Cash taken {rMoney(cashTaken)}</div>}</td>
              <td style={{ ...cell, textAlign: 'right' }}>{showDiff(dCash)}</td>
            </tr>
            <tr><td style={cell}>Bank transfers<div style={{ fontSize: 12, color: SAGE }}>Check these arrive in the bank</div></td><td style={{ ...cell, textAlign: 'right' }}>{rMoney(exp.bank_transfer)}</td><td style={cell} /><td style={cell} /></tr>
            <tr><td style={cell}>Gift cards used<div style={{ fontSize: 12, color: SAGE }}>Not in the till — for information</div></td><td style={{ ...cell, textAlign: 'right' }}>{rMoney(exp.gift_card)}</td><td style={cell} /><td style={cell} /></tr>
            <tr><td style={cell}>Online deposits (Stripe)<div style={{ fontSize: 12, color: SAGE }}>Paid online — go straight to the bank</div></td><td style={{ ...cell, textAlign: 'right' }}>{rMoney(exp.stripe)}</td><td style={cell} /><td style={cell} /></tr>
            <tr style={{ fontWeight: 700 }}><td style={cell}>All payments recorded today</td><td style={{ ...cell, textAlign: 'right' }}>{rMoney(exp.card + exp.cash + exp.bank_transfer + exp.gift_card + exp.stripe)}</td><td style={cell} /><td style={cell} /></tr>
          </tbody>
        </table>
        <div style={{ ...S.formField, marginTop: 14 }}>
          <label style={S.fieldLabel}>Notes {(dCard || dCash) ? '(required — explain any difference)' : ''}</label>
          <textarea style={{ ...S.input, minHeight: 60, fontFamily: 'inherit' }} value={notes} onChange={e => setNotes(e.target.value)} placeholder="e.g. $20 short — gave change from float; EFTPOS refund for Jane" />
        </div>
        {err && <div style={{ color: '#c0392b', fontSize: 13, marginTop: 8 }}>{err}</div>}
        {msg && <div style={{ color: '#2e7d4f', fontSize: 13, marginTop: 8 }}>{msg}</div>}
        <button style={{ ...S.primaryBtn, marginTop: 12, opacity: saving ? 0.7 : 1 }} onClick={save} disabled={saving}>{saving ? 'Saving…' : existing ? 'Update end of day' : 'Close the day'}</button>
      </div>

      <ReportTable title="Every payment today" header={['Time', 'Client / item', 'Method', 'Amount']}
        rows={pays.map(p => { const t = new Date(p.paid_at); return [fmtTime(t.getHours(), t.getMinutes()), who(p), PAY_LABELS[p.method] || p.method, rMoney(p.amount)] })}
        csvName={`vihara-payments-${date}.csv`} note="Use this to tick off EFTPOS receipts if the machine doesn't match." />

      <ReportTable title="Recent end-of-day counts" header={['Date', 'EFTPOS', 'Cash taken', 'EFTPOS diff', 'Cash diff', 'Closed by', 'Notes']}
        rows={history.map(c => [new Date(`${c.close_date}T12:00:00`).toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short' }),
          rMoney(c.counted?.card), rMoney(c.counted?.cash_taken),
          c.counted?.card_difference ? rMoney(c.counted.card_difference) : '✓', c.counted?.cash_difference ? rMoney(c.counted.cash_difference) : '✓',
          c.closed_by || '', c.notes || ''])}
        csvName={`vihara-end-of-day-history.csv`} />
    </div>
  )
}

// ── Admin Dashboard ───────────────────────────────────────────────────────────
function AdminDashboard({ staff }) {
  const [appts, setAppts] = useState([])
  const [weekAppts, setWeekAppts] = useState([])
  const [loading, setLoading] = useState(true)
  const [weekOffset, setWeekOffset] = useState(0)

  const getWeekBounds = (offset = 0) => {
    const now = new Date()
    const day = now.getDay()
    const mon = new Date(now); mon.setDate(now.getDate() - ((day + 6) % 7) + offset * 7); mon.setHours(0,0,0,0)
    const sun = new Date(mon); sun.setDate(mon.getDate() + 6); sun.setHours(23,59,59,999)
    return { mon, sun }
  }

  useEffect(() => {
    if (!supabase) { setLoading(false); return }
    const today = new Date()
    const todayStr = today.toLocaleDateString('en-CA')
    const dayStart = new Date(`${todayStr}T00:00:00${melOffset(todayStr)}`).toISOString()
    const dayEnd   = new Date(`${todayStr}T23:59:59${melOffset(todayStr)}`).toISOString()
    supabase.from('appointments')
      .select('*, clients(first_name, last_name, email, phone), appointment_services(service_name, duration_mins, price)')
      .gte('start_time', dayStart).lte('start_time', dayEnd)
      .not('status', 'in', '("cancelled","no_show")')
      .order('start_time')
      .then(({ data }) => { setAppts((data || []).filter(a => !isBusy(a))); setLoading(false) })
  }, [])

  useEffect(() => {
    if (!supabase) return
    const { mon, sun } = getWeekBounds(weekOffset)
    supabase.from('appointments')
      .select('*, clients(first_name, last_name), appointment_services(service_name, duration_mins)')
      .gte('start_time', mon.toISOString()).lte('start_time', sun.toISOString())
      .not('status', 'in', '("cancelled","no_show")')
      .then(({ data }) => setWeekAppts((data || []).filter(a => !isBusy(a))))
  }, [weekOffset])

  const staffName = (id) => staff.find(s => s.id === id)?.name || '—'
  const { mon, sun } = getWeekBounds(weekOffset)
  const weekDays = Array.from({ length: 7 }, (_, i) => { const d = new Date(mon); d.setDate(mon.getDate() + i); return d })
  const totalRevToday = appts.reduce((s, a) => s + (a.total_price || 0), 0)

  return (
    <div>
      <h2 style={S.adminPageTitle}>Dashboard</h2>

      {/* KPI tiles */}
      <div style={{ display: 'flex', gap: 16, marginBottom: 32, flexWrap: 'wrap' }}>
        {[
          { label: "Today's bookings", value: loading ? '—' : appts.length },
          { label: "Revenue today", value: loading ? '—' : `$${totalRevToday}` },
          { label: "Week commencing", value: mon.toLocaleDateString('en-AU', { day: 'numeric', month: 'short' }) },
        ].map(t => (
          <div key={t.label} style={S.kpiTile}>
            <div style={S.kpiValue}>{t.value}</div>
            <div style={S.kpiLabel}>{t.label}</div>
          </div>
        ))}
      </div>

      {/* Today's appointments */}
      <div style={S.adminCard}>
        <div style={S.adminCardTitle}>Today — {new Date().toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long' })}</div>
        {loading ? (
          <div style={{ padding: 24, color: SAGE, fontSize: 14 }}>Loading…</div>
        ) : appts.length === 0 ? (
          <div style={{ padding: 24, color: SAGE, fontSize: 14 }}>No appointments today.</div>
        ) : appts.map(a => {
          const start = new Date(a.start_time)
          const end = new Date(a.end_time)
          const client = a.clients
          const svc = a.appointment_services?.[0]
          return (
            <div key={a.id} style={S.adminApptRow}>
              <div style={S.adminApptTime}>
                {fmtTime(start.getHours(), start.getMinutes())}<br />
                <span style={{ fontSize: 11, color: SAGE }}>–{fmtTime(end.getHours(), end.getMinutes())}</span>
              </div>
              <div style={{ flex: 1 }}>
                <div style={{ fontWeight: 600, fontSize: 14 }}>{client?.first_name} {client?.last_name}</div>
                <div style={{ fontSize: 13, color: SAGE }}>{svc?.service_name || '—'}</div>
              </div>
              <div style={{ textAlign: 'right', fontSize: 13 }}>
                <div style={{ color: WALNUT }}>{staffName(a.staff_id)}</div>
                <div style={{ color: GOLD, fontWeight: 600 }}>${a.total_price}</div>
              </div>
              <ApptStatusBadge status={a.status} />
            </div>
          )
        })}
      </div>

      {/* Weekly calendar */}
      <div style={S.adminCard}>
        <div style={{ ...S.adminCardTitle, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span>Week of {mon.toLocaleDateString('en-AU', { day: 'numeric', month: 'short' })} – {sun.toLocaleDateString('en-AU', { day: 'numeric', month: 'short' })}</span>
          <div style={{ display: 'flex', gap: 8 }}>
            <button style={S.calNav} onClick={() => setWeekOffset(w => w - 1)}>‹</button>
            <button style={S.calNav} onClick={() => setWeekOffset(0)}>Today</button>
            <button style={S.calNav} onClick={() => setWeekOffset(w => w + 1)}>›</button>
          </div>
        </div>
        <div style={{ overflowX: 'auto' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', minWidth: 560 }}>
            {weekDays.map((d, i) => {
              const isToday = d.toDateString() === new Date().toDateString()
              const dayAppts = weekAppts.filter(a => new Date(a.start_time).toDateString() === d.toDateString())
              return (
                <div key={i} style={{ borderRight: i < 6 ? `1px solid ${BORDER}` : 'none', minHeight: 120 }}>
                  <div style={{ padding: '8px 10px', borderBottom: `1px solid ${BORDER}`, fontSize: 12, fontWeight: isToday ? 700 : 400, color: isToday ? GOLD : SAGE, background: isToday ? '#FBF5EA' : 'transparent' }}>
                    {d.toLocaleDateString('en-AU', { weekday: 'short' })} {d.getDate()}
                  </div>
                  <div style={{ padding: '6px 8px', display: 'flex', flexDirection: 'column', gap: 4 }}>
                    {dayAppts.map(a => {
                      const start = new Date(a.start_time)
                      const svc = a.appointment_services?.[0]
                      return (
                        <div key={a.id} style={S.calApptChip}>
                          <div style={{ fontWeight: 600, fontSize: 11 }}>{fmtTime(start.getHours(), start.getMinutes())}</div>
                          <div style={{ fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{a.clients?.first_name} {a.clients?.last_name?.[0]}.</div>
                          <div style={{ fontSize: 10, color: SAGE, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{svc?.service_name}</div>
                        </div>
                      )
                    })}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      </div>
    </div>
  )
}

// ── Admin Appointments ────────────────────────────────────────────────────────
function AdminAppointments({ staff }) {
  const [appts, setAppts] = useState([])
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState('all')
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')

  useEffect(() => {
    if (!supabase) { setLoading(false); return }
    let q = supabase.from('appointments')
      .select('*, clients(first_name, last_name, email, phone), appointment_services(service_name, duration_mins, price)')
      .order('start_time', { ascending: false })
      .limit(200)
    if (dateFrom) q = q.gte('start_time', new Date(`${dateFrom}T00:00:00${melOffset(dateFrom)}`).toISOString())
    if (dateTo)   q = q.lte('start_time', new Date(`${dateTo}T23:59:59${melOffset(dateTo)}`).toISOString())
    if (statusFilter !== 'all') q = q.eq('status', statusFilter)
    q.then(({ data }) => { setAppts((data || []).filter(a => !isBusy(a))); setLoading(false) })
  }, [statusFilter, dateFrom, dateTo])

  const updateStatus = async (id, status) => {
    if (!supabase) return
    await supabase.from('appointments').update({ status }).eq('id', id)
    setAppts(prev => prev.map(a => a.id === id ? { ...a, status } : a))
  }

  const staffName = (id) => staff.find(s => s.id === id)?.name || '—'

  const filtered = appts.filter(a => {
    if (!search) return true
    const q = search.toLowerCase()
    const c = a.clients
    return (c?.first_name + ' ' + c?.last_name).toLowerCase().includes(q) || c?.email?.toLowerCase().includes(q)
  })

  return (
    <div>
      <h2 style={S.adminPageTitle}>Appointments</h2>
      {/* Filters */}
      <div style={{ display: 'flex', gap: 12, marginBottom: 20, flexWrap: 'wrap' }}>
        <input style={{ ...S.input, flex: 1, minWidth: 180 }} placeholder="Search by name or email…" value={search} onChange={e => setSearch(e.target.value)} />
        <input style={{ ...S.input, width: 140 }} type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)} />
        <input style={{ ...S.input, width: 140 }} type="date" value={dateTo} onChange={e => setDateTo(e.target.value)} />
        <select style={{ ...S.input, width: 140 }} value={statusFilter} onChange={e => setStatusFilter(e.target.value)}>
          <option value="all">All statuses</option>
          <option value="confirmed">Confirmed</option>
          <option value="completed">Completed</option>
          <option value="cancelled">Cancelled</option>
          <option value="no_show">No show</option>
        </select>
      </div>
      <div style={S.adminCard}>
        {loading ? (
          <div style={{ padding: 24, color: SAGE, fontSize: 14 }}>Loading…</div>
        ) : filtered.length === 0 ? (
          <div style={{ padding: 24, color: SAGE, fontSize: 14 }}>No appointments found.</div>
        ) : filtered.map(a => {
          const start = new Date(a.start_time)
          const end = new Date(a.end_time)
          const c = a.clients
          const svc = a.appointment_services?.[0]
          return (
            <div key={a.id} style={S.adminApptRow}>
              <div style={S.adminApptTime}>
                <div style={{ fontSize: 12, color: SAGE }}>{start.toLocaleDateString('en-AU', { day: 'numeric', month: 'short' })}</div>
                <div style={{ fontWeight: 600 }}>{fmtTime(start.getHours(), start.getMinutes())}</div>
                <div style={{ fontSize: 11, color: SAGE }}>–{fmtTime(end.getHours(), end.getMinutes())}</div>
              </div>
              <div style={{ flex: 1 }}>
                <div style={{ fontWeight: 600, fontSize: 14 }}>{c?.first_name} {c?.last_name}</div>
                <div style={{ fontSize: 13, color: SAGE }}>{svc?.service_name || '—'} · {staffName(a.staff_id)}</div>
                {c?.email && <div style={{ fontSize: 12, color: SAGE }}>{c.email}</div>}
              </div>
              <div style={{ textAlign: 'right', fontSize: 13, display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 6 }}>
                <div style={{ color: GOLD, fontWeight: 600 }}>${a.total_price}</div>
                <ApptStatusBadge status={a.status} />
                {a.status === 'confirmed' && (
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button style={S.adminSmBtn} onClick={() => updateStatus(a.id, 'completed')}>✓ Done</button>
                    <button style={{ ...S.adminSmBtn, color: '#c0392b', borderColor: '#c0392b' }} onClick={() => updateStatus(a.id, 'cancelled')}>✕ Cancel</button>
                  </div>
                )}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

// ── Admin Clients ─────────────────────────────────────────────────────────────
function AdminClients() {
  const PAGE = 50
  const [clients, setClients] = useState([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(0)
  const [openId, setOpenId] = useState(null)

  // Search the whole client list on the server, 50 at a time, so it works with thousands of clients
  useEffect(() => {
    if (!supabase) { setLoading(false); return }
    setLoading(true)
    const t = setTimeout(() => {
      let q = supabase.from('clients')
        .select('id, first_name, last_name, email, phone, created_at, notes', { count: 'exact' })
      const words = search.trim().replace(/[%,()]/g, ' ').split(/\s+/).filter(Boolean)
      words.forEach(w => {
        const digits = w.replace(/\D/g, '')
        const ors = [`first_name.ilike.%${w}%`, `last_name.ilike.%${w}%`, `email.ilike.%${w}%`]
        if (digits.length >= 4) ors.push(`phone.ilike.%${digits.replace(/^61/, '0').split('').join('%')}%`)
        q = q.or(ors.join(','))
      })
      q.order('first_name', { ascending: true }).order('last_name', { ascending: true })
        .range(page * PAGE, page * PAGE + PAGE - 1)
        .then(({ data, count }) => { setClients(data || []); setTotal(count || 0); setLoading(false) })
    }, 250)
    return () => clearTimeout(t)
  }, [search, page])

  useEffect(() => { setPage(0) }, [search])

  if (openId) return <AdminClientRecord clientId={openId} onBack={() => setOpenId(null)} />

  const pages = Math.max(1, Math.ceil(total / PAGE))
  return (
    <div>
      <h2 style={S.adminPageTitle}>Clients</h2>
      <input style={{ ...S.input, marginBottom: 12 }} placeholder="Search by name, email or mobile…"
        value={search} onChange={e => setSearch(e.target.value)} autoFocus />
      <div style={{ fontSize: 13, color: SAGE, marginBottom: 12 }}>
        {loading ? 'Searching…' : `${total.toLocaleString()} client${total === 1 ? '' : 's'}${search ? ' found' : ''}`}
      </div>
      <div style={S.adminCard}>
        {!loading && clients.length === 0 ? (
          <div style={{ padding: 24, color: SAGE, fontSize: 14 }}>No clients found.</div>
        ) : clients.map(c => (
          <div key={c.id} style={{ ...S.adminRow, cursor: 'pointer' }} onClick={() => setOpenId(c.id)}>
            <div>
              <div style={{ fontWeight: 600, fontSize: 14 }}>{c.first_name} {c.last_name}</div>
              <div style={{ fontSize: 13, color: SAGE }}>{c.phone || ''}{c.phone && c.email ? ' · ' : ''}{c.email || ''}</div>
            </div>
            <div style={{ fontSize: 13, color: SAGE }}>View ›</div>
          </div>
        ))}
      </div>
      {pages > 1 && (
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', justifyContent: 'center' }}>
          <button style={S.adminSmBtn} disabled={page === 0} onClick={() => setPage(p => p - 1)}>‹ Previous</button>
          <span style={{ fontSize: 13, color: SAGE }}>Page {page + 1} of {pages}</span>
          <button style={S.adminSmBtn} disabled={page >= pages - 1} onClick={() => setPage(p => p + 1)}>Next ›</button>
        </div>
      )}
    </div>
  )
}

// One client's record: contact details, notes, money owing and their appointments
function AdminClientRecord({ clientId, onBack }) {
  const [client, setClient] = useState(null)
  const [appts, setAppts] = useState([])
  const [notes, setNotes] = useState('')
  const [saved, setSaved] = useState('')
  const [tab, setTab] = useState('upcoming')

  useEffect(() => {
    if (!supabase) return
    supabase.from('clients').select('*').eq('id', clientId).single()
      .then(({ data }) => { setClient(data); setNotes(data?.notes || '') })
    supabase.from('appointments')
      .select('id, start_time, status, total_price, deposit_paid, staff_id, location_id, staff_notes, appointment_services(service_name, sort_order)')
      .eq('client_id', clientId).order('start_time', { ascending: false })
      .then(({ data }) => setAppts(data || []))
  }, [clientId])

  const saveNotes = async () => {
    setSaved('Saving…')
    const { error } = await supabase.from('clients').update({ notes, updated_at: new Date().toISOString() }).eq('id', clientId)
    setSaved(error ? 'Could not save — please try again' : 'Saved')
    setTimeout(() => setSaved(''), 2500)
  }

  if (!client) return <div style={{ color: SAGE, fontSize: 14 }}>Loading…</div>

  const now = new Date()
  const live = appts.filter(a => a.status !== 'cancelled')
  const upcoming = live.filter(a => new Date(a.start_time) >= now).reverse()
  const past = appts.filter(a => new Date(a.start_time) < now || a.status === 'cancelled')
  const owing = upcoming.reduce((sum, a) => sum + Math.max(0, Number(a.total_price) - Number(a.deposit_paid)), 0)
  const paidAhead = upcoming.reduce((sum, a) => sum + Number(a.deposit_paid || 0), 0)
  const staffName = (id) => DEFAULT_STAFF.find(s => s.id === id)?.name || ''
  const locName = (id) => LOCATIONS.find(l => l.id === id)?.name || ''
  const statusLabel = { confirmed: 'Confirmed', pencilled: 'Pencilled-in', pending: 'Check', completed: 'Completed', cancelled: 'Cancelled', no_show: 'Did not show' }
  const list = tab === 'upcoming' ? upcoming : past
  const field = (label, value) => (
    <div style={{ display: 'flex', padding: '8px 0', borderBottom: `1px solid ${BORDER}`, fontSize: 14 }}>
      <div style={{ width: 130, color: SAGE }}>{label}</div><div style={{ color: WALNUT }}>{value || '—'}</div>
    </div>
  )

  return (
    <div>
      <button style={{ ...S.adminSmBtn, marginBottom: 16 }} onClick={onBack}>‹ All clients</button>
      <h2 style={{ ...S.adminPageTitle, marginBottom: 8 }}>{client.first_name} {client.last_name}</h2>
      <div style={{ fontSize: 13, color: SAGE, marginBottom: 20 }}>
        Client since {new Date(client.created_at).toLocaleDateString('en-AU', { month: 'long', year: 'numeric' })}
        {' · '}{live.filter(a => new Date(a.start_time) < now).length} past visit{live.filter(a => new Date(a.start_time) < now).length === 1 ? '' : 's'}
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 20 }}>
        <div style={{ ...S.adminCard, padding: '12px 18px' }}>
          {field('Mobile', client.phone && <a href={`tel:${client.phone.replace(/\s/g, '')}`} style={{ color: WALNUT }}>{client.phone}</a>)}
          {field('Email', client.email && <a href={`mailto:${client.email}`} style={{ color: WALNUT }}>{client.email}</a>)}
          {field('Birthday', client.date_of_birth && new Date(client.date_of_birth).toLocaleDateString('en-AU', { day: 'numeric', month: 'long' }))}
          {field('Paid ahead', `$${paidAhead.toFixed(2)}`)}
          {field('To pay on the day', `$${owing.toFixed(2)}`)}
        </div>
        <div style={{ ...S.adminCard, padding: '12px 18px' }}>
          <div style={{ fontSize: 13, color: SAGE, marginBottom: 6 }}>Notes (staff only)</div>
          <textarea style={{ ...S.input, minHeight: 110, fontSize: 14, resize: 'vertical' }} value={notes} onChange={e => setNotes(e.target.value)}
            placeholder="Preferences, sensitivities, anything the team should know…" />
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 8 }}>
            <button style={S.adminSmBtn} onClick={saveNotes} disabled={notes === (client.notes || '')}>Save notes</button>
            <span style={{ fontSize: 12, color: SAGE }}>{saved}</span>
          </div>
        </div>
      </div>

      <ClientConsults clientId={clientId} />

      <div style={{ display: 'flex', gap: 8, margin: '8px 0 12px' }}>
        {[['upcoming', `Upcoming (${upcoming.length})`], ['past', `Past & cancelled (${past.length})`]].map(([k, l]) => (
          <button key={k} style={{ ...S.adminSmBtn, padding: '6px 14px', fontSize: 13, background: tab === k ? WALNUT : 'none', color: tab === k ? '#fff' : WALNUT }}
            onClick={() => setTab(k)}>{l}</button>
        ))}
      </div>
      <div style={S.adminCard}>
        {list.length === 0 ? <div style={{ padding: 20, color: SAGE, fontSize: 14 }}>None.</div> : list.map(a => {
          const svc = (a.appointment_services || []).sort((x, y) => x.sort_order - y.sort_order).map(s => s.service_name).join(', ')
          return (
            <div key={a.id} style={{ ...S.adminRow, alignItems: 'flex-start' }}>
              <div>
                <div style={{ fontWeight: 600, fontSize: 14 }}>
                  {new Date(a.start_time).toLocaleString('en-AU', { timeZone: 'Australia/Melbourne', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' })}
                </div>
                <div style={{ fontSize: 13, color: SAGE }}>{svc || 'Treatment'} · {staffName(a.staff_id)}{locName(a.location_id) ? ` · ${locName(a.location_id)}` : ''}</div>
                {a.staff_notes && <div style={{ fontSize: 12, color: SAGE, marginTop: 4, maxWidth: 520 }}>{a.staff_notes}</div>}
              </div>
              <div style={{ textAlign: 'right', fontSize: 13, color: SAGE, whiteSpace: 'nowrap' }}>
                <div>{statusLabel[a.status] || a.status}</div>
                <div>${Number(a.total_price).toFixed(2)}{Number(a.deposit_paid) > 0 ? ` · paid $${Number(a.deposit_paid).toFixed(2)}` : ''}</div>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

// ── Admin Invoices ────────────────────────────────────────────────────────────
function AdminInvoices() {
  const [invoices, setInvoices] = useState([])
  const [loading, setLoading] = useState(true)
  const [filter, setFilter] = useState('all')

  useEffect(() => {
    if (!supabase) { setLoading(false); return }
    let q = supabase.from('invoices')
      .select('*, clients(first_name, last_name, email), appointments(start_time, appointment_services(service_name))')
      .order('created_at', { ascending: false })
      .limit(200)
    if (filter !== 'all') q = q.eq('status', filter)
    q.then(({ data }) => { setInvoices(data || []); setLoading(false) })
  }, [filter])

  const totalRevenue = invoices.filter(i => i.status === 'paid').reduce((s, i) => s + (i.amount_paid || 0), 0)
  const totalOutstanding = invoices.filter(i => i.status !== 'paid').reduce((s, i) => s + ((i.total || 0) - (i.amount_paid || 0)), 0)

  return (
    <div>
      <h2 style={S.adminPageTitle}>Invoices</h2>
      <div style={{ display: 'flex', gap: 16, marginBottom: 24, flexWrap: 'wrap' }}>
        <div style={S.kpiTile}><div style={S.kpiValue}>${totalRevenue}</div><div style={S.kpiLabel}>Total collected</div></div>
        <div style={S.kpiTile}><div style={S.kpiValue}>${totalOutstanding}</div><div style={S.kpiLabel}>Outstanding</div></div>
      </div>
      <div style={{ marginBottom: 16 }}>
        <select style={{ ...S.input, width: 160 }} value={filter} onChange={e => setFilter(e.target.value)}>
          <option value="all">All invoices</option>
          <option value="paid">Paid</option>
          <option value="partial">Partial</option>
          <option value="unpaid">Unpaid</option>
        </select>
      </div>
      <div style={S.adminCard}>
        {loading ? (
          <div style={{ padding: 24, color: SAGE, fontSize: 14 }}>Loading…</div>
        ) : invoices.length === 0 ? (
          <div style={{ padding: 24, color: SAGE, fontSize: 14 }}>No invoices found.</div>
        ) : invoices.map(inv => {
          const c = inv.clients
          const appt = inv.appointments
          const svc = appt?.appointment_services?.[0]
          const apptDate = appt?.start_time ? new Date(appt.start_time) : null
          const statusColors = { paid: '#2ecc71', partial: '#f39c12', unpaid: '#c0392b' }
          return (
            <div key={inv.id} style={S.adminRow}>
              <div style={{ flex: 1 }}>
                <div style={{ fontWeight: 600, fontSize: 14 }}>{c?.first_name} {c?.last_name}</div>
                <div style={{ fontSize: 13, color: SAGE }}>{svc?.service_name || '—'}{apptDate ? ` · ${apptDate.toLocaleDateString('en-AU', { day: 'numeric', month: 'short' })}` : ''}</div>
              </div>
              <div style={{ textAlign: 'right', display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4 }}>
                <div style={{ fontWeight: 600, color: WALNUT }}>${inv.total}</div>
                <div style={{ fontSize: 12, color: SAGE }}>Paid: ${inv.amount_paid || 0}</div>
                <span style={{ fontSize: 11, padding: '2px 8px', borderRadius: 10, background: statusColors[inv.status] + '22', color: statusColors[inv.status], fontWeight: 600, textTransform: 'uppercase', letterSpacing: 0.5 }}>{inv.status}</span>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

// ── Appointment status badge ──────────────────────────────────────────────────
function ApptStatusBadge({ status }) {
  const colors = { confirmed: GOLD, completed: '#2ecc71', cancelled: '#c0392b', no_show: '#999' }
  return (
    <span style={{ fontSize: 11, padding: '2px 8px', borderRadius: 10, background: (colors[status] || SAGE) + '22', color: colors[status] || SAGE, fontWeight: 600, textTransform: 'uppercase', letterSpacing: 0.5 }}>
      {status?.replace('_', ' ')}
    </span>
  )
}

// ── Setup: services, add-ons and staff (saved to the database) ────────────────
const LOC_CHOICES = [['00000000-0000-0000-0000-000000000001', 'Parkdale'], ['00000000-0000-0000-0000-000000000002', 'Dromana']]
const clone = (x) => JSON.parse(JSON.stringify(x))

async function saveCatalogue({ categories, addons, staff }) {
  const data = { categories: clone(categories), addons: clone(addons), staff: staff.map(({ id, name, role }) => ({ id, name, role })) }
  if (!supabase) throw new Error('Not connected to the database.')
  const { error } = await supabase.from('catalogue_overrides').upsert({ id: 'main', data, updated_at: new Date().toISOString() })
  if (error) throw new Error(error.message.includes('catalogue_overrides') ? 'The setup table is missing — run the 2026-12-05 setup SQL in Supabase first.' : error.message)
  applyCatalogue(data)
}

function useCatalogueSaver({ categories, setCategories, allAddons, setAllAddons, staff, setStaff }) {
  return async (next) => {
    await saveCatalogue({ categories: next.categories ?? categories, addons: next.addons ?? allAddons, staff: next.staff ?? staff })
    setCategories(clone(DEFAULT_CATEGORIES)); setAllAddons(clone(DEFAULT_ADDONS)); setStaff(clone(DEFAULT_STAFF))
  }
}

const chk = (on) => ({ display: 'flex', alignItems: 'center', gap: 8, padding: '7px 10px', borderRadius: 8, border: `1px solid ${on ? WALNUT : BORDER}`, background: on ? CREAM : WHITE, cursor: 'pointer', fontSize: 13, color: WALNUT })
function CheckChips({ options, value, onChange }) {
  const set = new Set(value || [])
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
      {options.map(([id, label]) => (
        <label key={id} style={chk(set.has(id))}>
          <input type="checkbox" checked={set.has(id)} onChange={e => { const n = new Set(set); e.target.checked ? n.add(id) : n.delete(id); onChange([...n]) }} />
          {label}
        </label>
      ))}
    </div>
  )
}

function SetupModal({ title, children, onClose, onSave, saving, error }) {
  return (
    <div style={S.modalOverlay}>
      <div style={{ ...S.modal, maxWidth: 620, maxHeight: '90vh', overflowY: 'auto' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
          <h3 style={{ margin: 0, fontSize: 20, fontWeight: 700, color: WALNUT, fontFamily: "'Cormorant Garamond', Georgia, serif" }}>{title}</h3>
          <button style={S.modalClose} onClick={onClose}>✕</button>
        </div>
        {children}
        {error && <div style={{ color: '#c0392b', fontSize: 13, marginTop: 10, padding: '8px 12px', background: '#fdf0ee', borderRadius: 8 }}>{error}</div>}
        <div style={{ display: 'flex', gap: 10, marginTop: 20 }}>
          <button style={{ ...S.ghostBtn, flex: 1 }} onClick={onClose} disabled={saving}>Cancel</button>
          <button style={{ ...S.primaryBtn, flex: 2, opacity: saving ? 0.7 : 1 }} onClick={onSave} disabled={saving}>{saving ? 'Saving…' : 'Save changes'}</button>
        </div>
      </div>
    </div>
  )
}

const Field = ({ label, children, hint }) => (
  <div style={{ ...S.formField, marginBottom: 14 }}>
    <label style={S.fieldLabel}>{label}</label>
    {children}
    {hint && <div style={{ fontSize: 12, color: SAGE, marginTop: 4 }}>{hint}</div>}
  </div>
)

function ServiceEditor({ svc, catId, couples, staff, allAddons, onClose, onSave }) {
  const [f, setF] = useState(() => ({ name: '', price: '', duration: 60, description: '', locations: LOC_CHOICES.map(l => l[0]), staff: staff.map(s => s.id), addons: [], hidden: false, ...clone(svc || {}) }))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const up = (k) => (e) => setF(p => ({ ...p, [k]: e.target.value }))
  const save = async () => {
    setError('')
    if (!f.name.trim()) return setError('Please enter a name.')
    const price = Number(f.price), duration = Number(f.duration)
    if (!(price >= 0)) return setError('Please enter a price.')
    if (!(duration > 0) || duration % 5) return setError('Please enter the length in minutes (a multiple of 5).')
    if (!f.locations.length) return setError('Please choose at least one location.')
    if (!f.staff.length) return setError('Please choose at least one therapist.')
    setSaving(true)
    try { await onSave({ ...f, name: f.name.trim(), price, duration }, catId); onClose() }
    catch (e) { setError(e.message) } finally { setSaving(false) }
  }
  return (
    <SetupModal title={svc ? 'Edit treatment' : 'New treatment'} onClose={onClose} onSave={save} saving={saving} error={error}>
      <Field label="Name"><input style={S.input} value={f.name} onChange={up('name')} /></Field>
      <div style={S.formRow}>
        <Field label={couples ? 'Price for two ($)' : 'Price ($)'}><input style={S.input} inputMode="decimal" value={f.price} onChange={up('price')} /></Field>
        <Field label="Length (minutes)"><input style={S.input} inputMode="numeric" value={f.duration} onChange={up('duration')} /></Field>
      </div>
      <Field label="Description" hint="Shown to clients on the booking page.">
        <textarea style={{ ...S.input, minHeight: 120, resize: 'vertical', fontFamily: 'inherit', lineHeight: 1.5 }} value={f.description || ''} onChange={up('description')} />
      </Field>
      <Field label="Offered at"><CheckChips options={LOC_CHOICES} value={f.locations} onChange={v => setF(p => ({ ...p, locations: v }))} /></Field>
      <Field label="Therapists who can do it"><CheckChips options={staff.map(s => [s.id, s.name])} value={f.staff} onChange={v => setF(p => ({ ...p, staff: v }))} /></Field>
      {!couples && (
        <Field label="Add-ons clients can choose"><CheckChips options={allAddons.map(a => [a.id, `${a.name} · $${a.price}`])} value={f.addons} onChange={v => setF(p => ({ ...p, addons: v }))} /></Field>
      )}
      <label style={{ ...chk(!f.hidden), display: 'inline-flex' }}>
        <input type="checkbox" checked={!f.hidden} onChange={e => setF(p => ({ ...p, hidden: !e.target.checked }))} />
        Show on the online booking page
      </label>
    </SetupModal>
  )
}

function AdminServices({ categories, setCategories, allAddons, setAllAddons, staff, setStaff }) {
  const persist = useCatalogueSaver({ categories, setCategories, allAddons, setAllAddons, staff, setStaff })
  const [editing, setEditing] = useState(null)   // { svc, catId, couples }
  const staffName = (id) => staff.find(s => s.id === id)?.name
  const saveService = async (svc, catId) => {
    const next = clone(categories)
    const cat = next.find(c => c.id === catId)
    const i = cat.services.findIndex(x => x.id === svc.id)
    if (i >= 0) cat.services[i] = svc
    else cat.services.push({ ...svc, id: 's' + Date.now().toString(36), ...(cat.couples ? { couples: true } : {}) })
    await persist({ categories: next })
  }
  return (
    <div>
      <h2 style={S.adminPageTitle}>Services</h2>
      <p style={{ color: SAGE, fontSize: 14, marginTop: -8, marginBottom: 18 }}>Click a treatment to change its price, length, description, therapists or add-ons. Changes show on the booking page straight away.</p>
      {categories.map(cat => (
        <div key={cat.id} style={S.adminCard}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <h3 style={S.adminCardTitle}>{cat.name}</h3>
            <button style={S.adminSmBtn} onClick={() => setEditing({ svc: null, catId: cat.id, couples: !!cat.couples })}>+ Add treatment</button>
          </div>
          {cat.services.map(svc => (
            <div key={svc.id} style={{ ...S.adminRow, cursor: 'pointer', opacity: svc.hidden ? 0.5 : 1 }} onClick={() => setEditing({ svc, catId: cat.id, couples: !!cat.couples })}>
              <div>
                <span style={{ fontWeight: 600 }}>{svc.name}</span>
                {svc.couples && <span style={S.adminBadge}>Couples</span>}
                {svc.hidden && <span style={S.adminBadge}>Hidden online</span>}
                <div style={{ fontSize: 12, color: SAGE, marginTop: 2 }}>
                  {LOC_CHOICES.filter(([id]) => (svc.locations || []).includes(id)).map(l => l[1]).join(' & ')} · {(svc.staff || []).map(staffName).filter(Boolean).join(', ')}
                </div>
              </div>
              <span style={S.adminMeta}>{fmt(svc.duration)} · ${svc.price} ›</span>
            </div>
          ))}
        </div>
      ))}
      {editing && <ServiceEditor {...editing} staff={staff} allAddons={allAddons} onClose={() => setEditing(null)} onSave={saveService} />}
    </div>
  )
}

function AddonEditor({ addon, categories, onClose, onSave }) {
  const soloServices = categories.filter(c => !c.couples).flatMap(c => c.services)
  const [f, setF] = useState(() => ({ name: '', price: '', duration: 15, hidden: false, ...clone(addon || {}) }))
  const [onServices, setOnServices] = useState(() => addon ? soloServices.filter(s => (s.addons || []).includes(addon.id)).map(s => s.id) : [])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const up = (k) => (e) => setF(p => ({ ...p, [k]: e.target.value }))
  const save = async () => {
    setError('')
    if (!f.name.trim()) return setError('Please enter a name.')
    const price = Number(f.price), duration = Number(f.duration)
    if (!(price >= 0)) return setError('Please enter a price.')
    if (!(duration >= 0) || duration % 5) return setError('Please enter the extra time in minutes (0 or a multiple of 5).')
    setSaving(true)
    try { await onSave({ ...f, name: f.name.trim(), price, duration }, onServices); onClose() }
    catch (e) { setError(e.message) } finally { setSaving(false) }
  }
  return (
    <SetupModal title={addon ? 'Edit add-on' : 'New add-on'} onClose={onClose} onSave={save} saving={saving} error={error}>
      <Field label="Name"><input style={S.input} value={f.name} onChange={up('name')} /></Field>
      <div style={S.formRow}>
        <Field label="Price ($)"><input style={S.input} inputMode="decimal" value={f.price} onChange={up('price')} /></Field>
        <Field label="Extra time (minutes)" hint="0 if it doesn't add time."><input style={S.input} inputMode="numeric" value={f.duration} onChange={up('duration')} /></Field>
      </div>
      <Field label="Offered with these treatments"><CheckChips options={soloServices.map(s => [s.id, s.name])} value={onServices} onChange={setOnServices} /></Field>
      <label style={{ ...chk(!f.hidden), display: 'inline-flex' }}>
        <input type="checkbox" checked={!f.hidden} onChange={e => setF(p => ({ ...p, hidden: !e.target.checked }))} />
        Show on the online booking page
      </label>
    </SetupModal>
  )
}

function AdminAddons({ categories, setCategories, allAddons, setAllAddons, staff, setStaff }) {
  const persist = useCatalogueSaver({ categories, setCategories, allAddons, setAllAddons, staff, setStaff })
  const [editing, setEditing] = useState(undefined)   // undefined = closed, null = new
  const saveAddon = async (a, serviceIds) => {
    const addons = clone(allAddons)
    const id = a.id || 'ao' + Date.now().toString(36)
    const i = addons.findIndex(x => x.id === id)
    if (i >= 0) addons[i] = { ...a, id }
    else addons.push({ ...a, id })
    const cats = clone(categories)
    const want = new Set(serviceIds)
    cats.filter(c => !c.couples).forEach(c => c.services.forEach(s => {
      const has = (s.addons || []).includes(id)
      if (want.has(s.id) && !has) s.addons = [...(s.addons || []), id]
      if (!want.has(s.id) && has) s.addons = s.addons.filter(x => x !== id)
    }))
    await persist({ addons, categories: cats })
  }
  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <h2 style={S.adminPageTitle}>Add-ons</h2>
        <button style={S.adminSmBtn} onClick={() => setEditing(null)}>+ Add add-on</button>
      </div>
      <div style={S.adminCard}>
        {allAddons.map(a => (
          <div key={a.id} style={{ ...S.adminRow, cursor: 'pointer', opacity: a.hidden ? 0.5 : 1 }} onClick={() => setEditing(a)}>
            <span style={{ fontWeight: 600 }}>{a.name}{a.hidden && <span style={S.adminBadge}>Hidden online</span>}</span>
            <span style={S.adminMeta}>{a.duration > 0 ? `+${fmt(a.duration)} · ` : ''}${a.price} ›</span>
          </div>
        ))}
      </div>
      {editing !== undefined && <AddonEditor addon={editing} categories={categories} onClose={() => setEditing(undefined)} onSave={saveAddon} />}
    </div>
  )
}

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
function StaffEditor({ person, categories, onClose, onSave }) {
  const allServices = categories.flatMap(c => c.services.map(s => ({ ...s, catName: c.name })))
  const [f, setF] = useState({ name: person.name, role: person.role || '', phone: '', email: '', notes: '' })
  const [does, setDoes] = useState(() => allServices.filter(s => (s.staff || []).includes(person.id)).map(s => s.id))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!supabase) return
    supabase.from('staff_details').select('phone, email, notes').eq('staff_id', person.id).maybeSingle()
      .then(({ data }) => { if (data) setF(p => ({ ...p, phone: data.phone || '', email: data.email || '', notes: data.notes || '' })) })
  }, [person.id])
  const up = (k) => (e) => setF(p => ({ ...p, [k]: e.target.value }))
  const todayStr = new Date().toLocaleDateString('en-CA')
  const roster = ROSTER.filter(r => r.staff === person.id && (!r.until || r.until >= todayStr))
  const save = async () => {
    setError('')
    if (!f.name.trim()) return setError('Please enter a name.')
    if (f.email.trim() && !isEmail(f.email.trim())) return setError('Please check the email address.')
    setSaving(true)
    try { await onSave({ ...person, name: f.name.trim(), role: f.role.trim() }, f, does); onClose() }
    catch (e) { setError(e.message) } finally { setSaving(false) }
  }
  return (
    <SetupModal title={person.name} onClose={onClose} onSave={save} saving={saving} error={error}>
      <div style={S.formRow}>
        <Field label="Name"><input style={S.input} value={f.name} onChange={up('name')} /></Field>
        <Field label="Title" hint="Shown to clients when they choose a therapist."><input style={S.input} value={f.role} onChange={up('role')} /></Field>
      </div>
      <div style={S.formRow}>
        <Field label="Mobile"><input style={S.input} type="tel" value={f.phone} onChange={up('phone')} placeholder="04XX XXX XXX" /></Field>
        <Field label="Email"><input style={S.input} type="email" value={f.email} onChange={up('email')} /></Field>
      </div>
      <Field label="Notes" hint="Private — only seen in admin."><textarea style={{ ...S.input, minHeight: 70, fontFamily: 'inherit' }} value={f.notes} onChange={up('notes')} /></Field>
      <Field label="Working days">
        <div style={{ fontSize: 13, color: WALNUT, lineHeight: 1.7 }}>
          {roster.length ? roster.map((r, i) => (
            <div key={i}>{r.days.map(d => DAY_NAMES[d]).join(', ')} · {LOC_CHOICES.find(l => l[0] === r.location)?.[1] || ''}{r.fortnightlyFrom ? ' (fortnightly)' : ''}{r.from ? ` from ${r.from}` : ''}{r.until ? ` until ${r.until}` : ''}</div>
          )) : <span style={{ color: SAGE }}>Not on the roster</span>}
          <div style={{ fontSize: 12, color: SAGE }}>To change working days, use Days off for one-off changes, or ask Claude to update the roster.</div>
        </div>
      </Field>
      {categories.map(c => (
        <Field key={c.id} label={`Can do — ${c.name}`}>
          <CheckChips options={c.services.map(s => [s.id, s.name])} value={does.filter(id => c.services.some(s => s.id === id))}
            onChange={v => setDoes(d => [...d.filter(id => !c.services.some(s => s.id === id)), ...v])} />
        </Field>
      ))}
    </SetupModal>
  )
}

function AdminStaff({ categories, setCategories, allAddons, setAllAddons, staff, setStaff }) {
  const persist = useCatalogueSaver({ categories, setCategories, allAddons, setAllAddons, staff, setStaff })
  const [editing, setEditing] = useState(null)
  const saveStaff = async (person, details, does) => {
    if (supabase) {
      const { error } = await supabase.from('staff_details').upsert({ staff_id: person.id, phone: details.phone.trim() || null, email: details.email.trim() || null, notes: details.notes.trim() || null, updated_at: new Date().toISOString() })
      if (error) throw new Error(error.message.includes('staff_details') ? 'The setup table is missing — run the 2026-12-05 setup SQL in Supabase first.' : error.message)
    }
    const want = new Set(does)
    const cats = clone(categories)
    cats.forEach(c => c.services.forEach(s => {
      const has = (s.staff || []).includes(person.id)
      if (want.has(s.id) && !has) s.staff = [...(s.staff || []), person.id]
      if (!want.has(s.id) && has) s.staff = s.staff.filter(x => x !== person.id)
    }))
    await persist({ categories: cats, staff: staff.map(s => s.id === person.id ? person : s) })
  }
  const count = (id) => categories.flatMap(c => c.services).filter(s => (s.staff || []).includes(id)).length
  return (
    <div>
      <h2 style={S.adminPageTitle}>Staff</h2>
      <div style={S.adminCard}>
        {staff.map(s => (
          <div key={s.id} style={{ ...S.adminRow, cursor: 'pointer' }} onClick={() => setEditing(s)}>
            <div>
              <div style={{ fontWeight: 600 }}>{s.name}</div>
              <div style={S.adminMeta}>{s.role}</div>
            </div>
            <span style={S.adminMeta}>{count(s.id)} treatments ›</span>
          </div>
        ))}
      </div>
      {editing && <StaffEditor person={editing} categories={categories} onClose={() => setEditing(null)} onSave={saveStaff} />}
    </div>
  )
}

function AdminSettings({ settings, setSettings }) {
  const upd = (field) => (e) => setSettings(p => ({...p, [field]: e.target.value}))
  return (
    <div>
      <h2 style={S.adminPageTitle}>Settings</h2>
      <div style={S.adminCard}>
        {[
          ['businessName','Business Name','text'],
          ['businessAddress','Address','text'],
          ['depositPercent','Deposit % (single)','number'],
          ['couplesDepositPercent','Deposit % (couples)','number'],
          ['businessHoursStart','Opening hour (24h)','number'],
          ['businessHoursEnd','Closing hour (24h)','number'],
          ['slotInterval','Slot interval (mins)','number'],
          ['stripePublishableKey','Stripe Publishable Key','text'],
          ['adminPin','Admin PIN','text'],
        ].map(([field, label, type]) => (
          <div key={field} style={{...S.formField, marginBottom: 16}}>
            <label style={S.fieldLabel}>{label}</label>
            <input style={S.input} type={type} value={settings[field] ?? ''} onChange={upd(field)} />
          </div>
        ))}
        <div style={{...S.formField, marginBottom: 16}}>
          <label style={S.fieldLabel}>Cancellation Policy</label>
          <textarea style={{...S.input, ...S.textarea}} value={settings.cancellationPolicy ?? ''} onChange={upd('cancellationPolicy')} rows={5} />
        </div>
      </div>
    </div>
  )
}

// ── Colours ───────────────────────────────────────────────────────────────────
const CREAM  = '#FAF6F0'
const SAND   = '#F0E8D8'
const WALNUT = '#3C2A1E'
const SAGE   = '#7A9278'
const GOLD   = '#C4A35A'
const WHITE  = '#FFFFFF'
const BORDER = '#E8DDD0'

// ── Styles ────────────────────────────────────────────────────────────────────
const S = {
  // Layout
  page: { minHeight: '100vh', background: CREAM, fontFamily: "'Cormorant Garamond', Georgia, serif", color: WALNUT },
  header: { background: WHITE, borderBottom: `1px solid ${BORDER}`, padding: '28px 40px 20px', display: 'flex', flexDirection: 'column', alignItems: 'center', textAlign: 'center', gap: 10 },
  logoWrap: {},
  logo: { margin: 0, fontSize: 21, fontWeight: 600, letterSpacing: 3, color: WALNUT, textTransform: 'uppercase', fontFamily: "'Cormorant Garamond', Georgia, serif" },
  logoSub: { margin: 0, fontSize: 12, color: SAGE, letterSpacing: 1.5, fontStyle: 'italic' },
  progressBar: { display: 'flex', gap: 7, marginTop: 4 },
  progressDot: { width: 7, height: 7, borderRadius: '50%', background: BORDER },
  progressActive: { background: GOLD },
  main: { maxWidth: 680, margin: '0 auto', padding: '48px 24px 120px' },
  stepWrap: {},
  stepTitle: { fontSize: 34, fontWeight: 600, margin: '0 0 10px', color: WALNUT, lineHeight: 1.2 },
  stepSub: { fontSize: 16, color: SAGE, margin: '0 0 32px', lineHeight: 1.6 },

  // Location selection
  locationCard: { flex: '1 1 220px', maxWidth: 260, padding: '40px 28px', border: `1px solid ${BORDER}`, borderRadius: 16, background: WHITE, cursor: 'pointer', textAlign: 'center', transition: 'border-color 0.2s, box-shadow 0.2s', fontFamily: "'Cormorant Garamond', Georgia, serif" },
  locationIcon: { fontSize: 20, color: GOLD, marginBottom: 14, letterSpacing: 2 },
  locationName: { fontSize: 22, fontWeight: 600, color: WALNUT, marginBottom: 10 },
  locationAddress: { fontSize: 13, color: SAGE, lineHeight: 1.6, marginBottom: 8 },
  locationTag: { fontSize: 11, color: GOLD, letterSpacing: 0.8, textTransform: 'uppercase', marginTop: 4, fontStyle: 'italic' },

  // Service categories
  catList: { display: 'flex', flexDirection: 'column', gap: 2, marginBottom: 32 },
  catBlock: { border: `1px solid ${BORDER}`, borderRadius: 10, overflow: 'hidden' },
  catHeader: { width: '100%', background: WHITE, border: 'none', padding: '15px 18px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', cursor: 'pointer', fontSize: 17, fontFamily: "'Cormorant Garamond', Georgia, serif", fontWeight: 600, color: WALNUT },
  chevron: { fontSize: 22, display: 'inline-block', transition: 'transform 0.2s', transformOrigin: 'center' },
  chevronOpen: { transform: 'rotate(90deg)' },
  svcRow: { display: 'flex', alignItems: 'center', gap: 14, padding: '13px 18px', borderTop: `1px solid ${BORDER}`, cursor: 'pointer', background: WHITE, transition: 'background 0.15s' },
  svcRowSel: { background: '#FBF5EA' },
  checkbox: { width: 18, height: 18, accentColor: GOLD, flexShrink: 0, cursor: 'pointer' },
  svcInfo: { flex: 1 },
  svcName: { fontSize: 15, fontWeight: 500, color: WALNUT },
  svcMeta: { fontSize: 13, color: SAGE, marginTop: 3 },
  couplesBadge: { fontSize: 11, color: GOLD, marginTop: 4, textTransform: 'uppercase', letterSpacing: 0.5 },

  // Who is this for
  whoCard: { flex: '1 1 200px', maxWidth: 240, padding: '36px 24px', border: `1px solid ${BORDER}`, borderRadius: 16, background: WHITE, cursor: 'pointer', textAlign: 'center', transition: 'border-color 0.2s, box-shadow 0.2s', fontFamily: "'Cormorant Garamond', Georgia, serif" },
  whoIcon: { fontSize: 20, color: GOLD, marginBottom: 14, letterSpacing: 4 },
  whoTitle: { fontSize: 20, fontWeight: 600, color: WALNUT, marginBottom: 8 },
  whoSub: { fontSize: 13, color: SAGE, lineHeight: 1.6 },

  // Add-ons
  addonList: { display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 32 },
  addonRow: { display: 'flex', alignItems: 'center', gap: 14, padding: '14px 16px', border: `1px solid ${BORDER}`, borderRadius: 10, cursor: 'pointer', background: WHITE },
  addonRowSel: { border: `1px solid ${GOLD}`, background: '#FBF5EA' },
  addonInfo: { flex: 1 },
  addonName: { fontSize: 15, fontWeight: 500, color: WALNUT },
  addonMeta: { fontSize: 13, color: SAGE, marginTop: 3 },

  // Staff
  staffGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(140px, 1fr))', gap: 12, marginBottom: 28 },
  staffCard: { padding: '18px 10px', border: `1px solid ${BORDER}`, borderRadius: 10, background: WHITE, cursor: 'pointer', textAlign: 'center', fontFamily: "'Cormorant Garamond', Georgia, serif", transition: 'border-color 0.15s' },
  staffCardActive: { border: `2px solid ${GOLD}`, background: '#FBF5EA' },
  staffInitial: { width: 44, height: 44, borderRadius: '50%', background: SAND, margin: '0 auto 10px', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 18, fontWeight: 700, color: WALNUT },
  staffName: { fontSize: 15, fontWeight: 600, color: WALNUT },
  staffRole: { fontSize: 11, color: SAGE, marginTop: 4, lineHeight: 1.4 },

  // Calendar
  calendar: { background: WHITE, border: `1px solid ${BORDER}`, borderRadius: 12, padding: 20, marginBottom: 24 },
  calHeader: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 },
  calNav: { background: 'none', border: 'none', fontSize: 24, cursor: 'pointer', color: WALNUT, padding: '2px 8px', lineHeight: 1 },
  calMonthLabel: { fontSize: 16, fontWeight: 600, color: WALNUT },
  calGrid: { display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: 4 },
  calDayLbl: { textAlign: 'center', fontSize: 11, color: SAGE, padding: '4px 0', fontWeight: 600, textTransform: 'uppercase' },
  calDay: { textAlign: 'center', padding: '7px 4px', borderRadius: 6, border: 'none', cursor: 'pointer', fontSize: 14, background: 'none', fontFamily: "'Cormorant Garamond', Georgia, serif", color: WALNUT },
  calDayPast: { color: '#C8BFB6', cursor: 'not-allowed' },
  calDaySelected: { background: GOLD, color: WHITE, fontWeight: 700 },

  // Time slots
  timeSection: { marginBottom: 28 },
  timeSectionTitle: { fontSize: 16, fontWeight: 600, color: WALNUT, margin: '0 0 16px' },
  timeGroupLabel: { fontSize: 11, fontWeight: 700, color: SAGE, textTransform: 'uppercase', letterSpacing: 1, marginBottom: 10 },
  timeGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(85px, 1fr))', gap: 8 },
  timeSlot: { padding: '9px 6px', border: `1px solid ${BORDER}`, borderRadius: 8, background: WHITE, cursor: 'pointer', fontSize: 14, fontFamily: "'Cormorant Garamond', Georgia, serif", color: WALNUT, textAlign: 'center' },
  timeSlotSel: { background: GOLD, borderColor: GOLD, color: WHITE, fontWeight: 700 },
  loadingText: { color: SAGE, fontStyle: 'italic', margin: '16px 0' },
  noSlots: { color: SAGE, fontStyle: 'italic', margin: '16px 0' },

  // Details form
  formRow: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, marginBottom: 16 },
  formField: { display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 16 },
  fieldLabel: { fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.8, color: WALNUT },
  input: { padding: '12px 14px', border: `1px solid ${BORDER}`, borderRadius: 8, fontSize: 15, fontFamily: "'Cormorant Garamond', Georgia, serif", color: WALNUT, background: WHITE, outline: 'none', width: '100%', boxSizing: 'border-box' },
  textarea: { resize: 'vertical', minHeight: 80 },

  // Cancellation policy
  policyBox: { background: SAND, borderRadius: 10, padding: '18px 20px', marginBottom: 24 },
  policyTitle: { fontSize: 15, fontWeight: 700, color: WALNUT, margin: '0 0 10px' },
  policyText: { fontSize: 14, color: WALNUT, lineHeight: 1.7, margin: '0 0 14px' },
  policyAgree: { display: 'flex', alignItems: 'center', fontSize: 14, color: WALNUT, cursor: 'pointer', fontWeight: 500 },

  // Buttons
  primaryBtn: { background: WALNUT, color: WHITE, border: 'none', padding: '13px 30px', borderRadius: 8, fontSize: 15, cursor: 'pointer', fontFamily: "'Cormorant Garamond', Georgia, serif", fontWeight: 600, letterSpacing: 0.5 },
  ghostBtn: { background: 'transparent', color: WALNUT, border: `1px solid ${BORDER}`, padding: '13px 24px', borderRadius: 8, fontSize: 15, cursor: 'pointer', fontFamily: "'Cormorant Garamond', Georgia, serif" },
  btnDisabled: { opacity: 0.4, cursor: 'not-allowed' },
  btnRow: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 24, gap: 12 },

  // Payment / summary
  summaryCard: { background: WHITE, border: `1px solid ${BORDER}`, borderRadius: 12, overflow: 'hidden', marginBottom: 20 },
  summarySection: { padding: '14px 18px', borderBottom: `1px solid ${BORDER}` },
  summaryLabel: { fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 1, color: SAGE, marginBottom: 10 },
  summaryRow: { display: 'flex', justifyContent: 'space-between', fontSize: 14, padding: '3px 0', color: WALNUT },
  summaryTotal: { fontWeight: 700, borderTop: `1px solid ${BORDER}`, paddingTop: 10, marginTop: 6, fontSize: 15 },

  depositBox: { background: SAND, borderRadius: 10, padding: '18px 20px', marginBottom: 20, textAlign: 'center' },
  depositTitle: { fontSize: 13, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.8, color: WALNUT, marginBottom: 10 },
  depositAmount: { fontSize: 28, fontWeight: 700, color: WALNUT, marginBottom: 6 },
  depositNote: { fontSize: 13, color: SAGE, lineHeight: 1.5 },
  payChoiceRow: { display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 10, textAlign: 'left' },
  payChoice: { display: 'flex', alignItems: 'center', fontSize: 15, color: WALNUT, cursor: 'pointer' },

  stripeBox: { background: WHITE, border: `1px solid ${BORDER}`, borderRadius: 10, padding: 18, marginBottom: 24 },
  stripeLabel: { fontSize: 12, fontWeight: 600, color: SAGE, textTransform: 'uppercase', letterSpacing: 0.8, marginBottom: 10 },
  stripePlaceholder: { padding: 16, background: CREAM, borderRadius: 6, fontSize: 14, color: SAGE, textAlign: 'center' },
  stripeNote: { fontSize: 14, color: SAGE, margin: 0, lineHeight: 1.5 },

  // Confirmation
  confirmIcon: { width: 60, height: 60, borderRadius: '50%', background: SAGE, color: WHITE, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 26, fontWeight: 700, margin: '0 auto 20px' },
  confirmCard: { background: WHITE, border: `1px solid ${BORDER}`, borderRadius: 12, padding: 22, textAlign: 'left', marginBottom: 20 },
  confirmRef: { fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 1, color: SAGE, marginBottom: 10 },
  confirmService: { fontSize: 18, fontWeight: 600, color: WALNUT, marginBottom: 6 },
  confirmMeta: { fontSize: 14, color: SAGE, marginBottom: 4 },
  confirmAddress: { fontSize: 14, color: SAGE, lineHeight: 1.6, marginBottom: 24 },

  // Floating summary bar
  floatingSummary: { position: 'fixed', bottom: 0, left: 0, right: 0, background: WALNUT, color: WHITE, padding: '12px 24px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', zIndex: 100, borderTop: `2px solid ${GOLD}` },
  floatServices: { fontSize: 13, opacity: 0.85 },
  floatPrice: { fontSize: 15, fontWeight: 700 },

  // Admin
  adminPage: { display: 'flex', minHeight: '100vh', fontFamily: 'system-ui, -apple-system, sans-serif' },
  adminSidebar: { width: 210, background: WALNUT, padding: '28px 16px', display: 'flex', flexDirection: 'column', gap: 4, flexShrink: 0 },
  adminLogo: { color: WHITE, fontSize: 18, fontWeight: 700, fontFamily: "'Cormorant Garamond', Georgia, serif", marginBottom: 20, lineHeight: 1.3 },
  adminNavBtn: { background: 'none', border: 'none', color: 'rgba(255,255,255,0.6)', padding: '9px 12px', textAlign: 'left', cursor: 'pointer', borderRadius: 6, fontSize: 13, fontFamily: 'system-ui, sans-serif', letterSpacing: 0.3 },
  adminNavActive: { background: 'rgba(255,255,255,0.15)', color: WHITE },
  adminTab: { background: 'none', border: 'none', color: 'rgba(255,255,255,0.6)', padding: '9px 12px', textAlign: 'left', cursor: 'pointer', borderRadius: 6, fontSize: 13, fontFamily: 'system-ui, sans-serif' },
  adminTabActive: { background: 'rgba(255,255,255,0.15)', color: WHITE },
  adminBack: { color: 'rgba(255,255,255,0.4)', fontSize: 12, textDecoration: 'none' },
  adminMain: { flex: 1, padding: 40, background: '#F5F4F1', overflowY: 'auto' },
  adminPageTitle: { fontSize: 22, fontWeight: 700, marginBottom: 24, color: WALNUT },
  adminCard: { background: WHITE, borderRadius: 10, border: `1px solid ${BORDER}`, marginBottom: 20, overflow: 'hidden' },
  adminCardTitle: { fontSize: 15, fontWeight: 700, color: WALNUT, padding: '14px 18px', borderBottom: `1px solid ${BORDER}`, margin: 0, background: CREAM },
  adminRow: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '11px 18px', borderBottom: `1px solid ${BORDER}`, fontSize: 14, color: WALNUT },
  adminMeta: { color: SAGE, fontSize: 13 },
  adminBadge: { display: 'inline-block', fontSize: 10, color: GOLD, border: `1px solid ${GOLD}`, borderRadius: 4, padding: '1px 6px', marginLeft: 8, textTransform: 'uppercase', letterSpacing: 0.5 },
  adminApptRow: { display: 'flex', alignItems: 'flex-start', gap: 16, padding: '14px 18px', borderBottom: `1px solid ${BORDER}`, fontSize: 14, color: WALNUT },
  adminApptTime: { width: 60, flexShrink: 0, fontSize: 13, fontWeight: 600, color: WALNUT, lineHeight: 1.4 },
  adminSmBtn: { background: 'none', border: `1px solid ${BORDER}`, borderRadius: 6, padding: '3px 10px', fontSize: 12, cursor: 'pointer', color: WALNUT },
  kpiTile: { background: WHITE, border: `1px solid ${BORDER}`, borderRadius: 10, padding: '20px 24px', minWidth: 140 },
  kpiValue: { fontSize: 28, fontWeight: 700, color: WALNUT, lineHeight: 1 },
  kpiLabel: { fontSize: 12, color: SAGE, marginTop: 6, textTransform: 'uppercase', letterSpacing: 0.5 },
  calApptChip: { background: '#FBF5EA', border: `1px solid ${BORDER}`, borderRadius: 5, padding: '4px 6px', cursor: 'default' },
  calNavBtn: { background: WHITE, border: `1px solid ${BORDER}`, borderRadius: 6, padding: '6px 10px', cursor: 'pointer', fontSize: 16, color: WALNUT, fontFamily: 'system-ui, sans-serif' },
  modalOverlay: { position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 },
  modal: { background: WHITE, borderRadius: 16, padding: 32, width: '100%', maxWidth: 560, maxHeight: '90vh', overflowY: 'auto', boxShadow: '0 16px 60px rgba(0,0,0,0.2)' },
  modalClose: { background: 'none', border: 'none', fontSize: 18, cursor: 'pointer', color: SAGE, padding: 4, lineHeight: 1 },
}
