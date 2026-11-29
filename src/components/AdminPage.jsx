import { viewSlipImage } from '../utils/slipVerifier'
import { useState, useEffect, useMemo, useRef } from 'react'
import { ACHIEVEMENTS, ACHIEVEMENTS_BY_RARITY, RARITY } from '../constants/achievements'
import {
  DEFAULT_RECEIPT_SETTINGS, AVAILABLE_FONTS, SEPARATOR_STYLES,
  PAPER_WIDTHS, FONT_WEIGHTS, buildSlipHTML, buildKitchenTicketHTML, fmtSlipDT
} from '../constants/receipt'
import { auth, db } from '../firebase'
import { signInWithEmailAndPassword, signOut, onAuthStateChanged } from 'firebase/auth'
import { collection, onSnapshot, doc, getDoc, deleteDoc, updateDoc, setDoc, serverTimestamp, addDoc, query, orderBy, limit, getDocs, where, Timestamp, writeBatch } from 'firebase/firestore'
import {
  BarChart, Bar, LineChart, Line, PieChart, Pie, Cell,
  XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer,
  AreaChart, Area, ComposedChart,
} from 'recharts'
import HistoryTab, { MemberHistoryModal, ThermalSlipModal, EditPaymentModal } from './HistoryTab'
import { calculateDepositDeadline, AdminManageBookingModal } from './BookingPage'
import SecurityTab from './SecurityTab'
import KrathongAdminTab from './KrathongAdminTab'
import DmRecommendationsTab from './DmRecommendationsTab'
import { toOptimizedUrl as convertImg, convertImageUrl } from '../utils/imageUrl'
import { checkBruteForceLockout, recordFailedLogin, recordSuccessfulLogin, logSecurityEvent } from '../utils/security'
import { syncMemberTierAchievements } from '../utils/achievementTierSync'
import { parseGamePlayerCount } from '../utils/bookingHelper'

/* ds-allow-hardcode: chart SVG attributes  -  CSS custom properties do not resolve in SVG fill/stroke attributes */
const CHART_COLORS  = ['#c62419', '#4ade80', '#60a5fa', '#fbbf24', '#f472b6', '#a78bfa', '#fb923c', '#34d399'] /* ds-allow-hardcode */
const CHART_AXIS    = '#888888' /* ds-allow-hardcode */
const CHART_AXIS_LG = '#444444' /* ds-allow-hardcode */
const CHART_GRID    = '#f0f0f0' /* ds-allow-hardcode */
const CHART_BAR_FOOD    = '#60a5fa' /* ds-allow-hardcode */
const CHART_BAR_PLAYERS = '#fbbf24' /* ds-allow-hardcode */
const CHART_LINE_PLAYER = '#a78bfa' /* ds-allow-hardcode */
const CHART_LINE_PARTY  = '#fbbf24' /* ds-allow-hardcode */

function fmtMoney(n) { return n >= 1000 ? `${(n/1000).toFixed(1)}K` : String(Math.round(n)) }
function fmtDate(d) { return `${d.getDate()}/${d.getMonth()+1}` }

// ─── Dashboard Tab ────────────────────────────────────────────────────────────
// ─── Dashboard Tab (Power BI Executive Business Intelligence) ─────────────────

// Helper to compute deposit for a payment session with exact per-game rates and zero-deposit support
function computePaymentDeposit(p, bookings = [], allGames = []) {
  // If no script or general food order, deposit is strictly 0
  const title = (p.scriptTitle || '').trim()
  if (!p.scriptId && (!title || title === 'ออเดอร์ทั่วไป' || title === 'หมวดหมู่อาหาร')) {
    return 0
  }
  if (!title && (!p.gameTotal || p.gameTotal <= 0)) {
    return 0
  }

  // 1. Check linked booking
  let matchedBooking = null
  if (p.bookingId) {
    matchedBooking = bookings.find(b => b.id === p.bookingId)
  }
  if (!matchedBooking && p.room && (p.openAt || p.paidAt)) {
    const pDate = p.openAt?.toDate?.() || (p.openAt?.seconds ? new Date(p.openAt.seconds * 1000) : (p.openAt ? new Date(p.openAt) : null)) ||
                  p.paidAt?.toDate?.() || (p.paidAt?.seconds ? new Date(p.paidAt.seconds * 1000) : (p.paidAt ? new Date(p.paidAt) : null))
    if (pDate && !isNaN(pDate.getTime())) {
      const pDateStr = pDate.toISOString().slice(0, 10)
      matchedBooking = bookings.find(b => b.date === pDateStr && b.room === p.room && b.status !== 'cancelled')
    }
  }

  // 2. Find matched game with normalized title matching
  const normTitle = title.toLowerCase().replace(/[\s\-_]+/g, '')
  const matchedGame = allGames.find(g => {
    if (p.scriptId && g.id === p.scriptId) return true
    const gTitleNorm = (g.title || g.name || '').trim().toLowerCase().replace(/[\s\-_]+/g, '')
    if (gTitleNorm && gTitleNorm === normTitle) return true
    if (normTitle && gTitleNorm && (normTitle.includes(gTitleNorm) || gTitleNorm.includes(normTitle))) return true
    return false
  })

  // 3. Determine per-person deposit amount accurately
  let depositPerPerson = 0
  if (matchedBooking && matchedBooking.depositAmount !== undefined && matchedBooking.depositAmount !== null && matchedBooking.depositAmount !== '') {
    depositPerPerson = Number(matchedBooking.depositAmount)
  } else if (matchedGame) {
    if (matchedGame.deposit !== undefined && matchedGame.deposit !== null && matchedGame.deposit !== '') {
      depositPerPerson = Number(matchedGame.deposit)
    } else if (matchedGame.noDeposit || matchedGame.depositRequired === false || Number(matchedGame.price) === 0) {
      depositPerPerson = 0
    } else {
      depositPerPerson = 300
    }
  } else {
    depositPerPerson = (p.gameTotal && p.gameTotal > 0) ? 300 : 0
  }

  // If game has no deposit (0), return 0 immediately
  if (depositPerPerson <= 0) return 0

  // 4. If booking has individual member records with deposit
  if (matchedBooking && Array.isArray(matchedBooking.members) && matchedBooking.members.length > 0) {
    const bookingDepositSum = matchedBooking.members
      .filter(m => m.paidDeposit)
      .reduce((s, m) => s + (Number(m.depositPaidAmount) || depositPerPerson), 0)
    if (bookingDepositSum > 0) return bookingDepositSum
  }

  // 5. Check payment members who paid deposit (!m.unpaidDeposit)
  const members = p.members || []
  const memberCount = members.length || 1
  const depositPaidMembers = members.filter(m => !m.unpaidDeposit)
  const depositEligibleCount = depositPaidMembers.length > 0 ? depositPaidMembers.length : memberCount

  return depositPerPerson * depositEligibleCount
}

function DashboardTab({ allGames = [], members = [], onGoTab }) {
  const [payments, setPayments] = useState([])
  const [bookings, setBookings] = useState([])
  const [evalList, setEvalList] = useState([])
  const [loading, setLoading] = useState(true)

  // Power BI Slicers State
  const [timeRange, setTimeRange] = useState('14d') // today, 7d, 14d, 30d, mtd, 90d, all, custom
  const [customStartDate, setCustomStartDate] = useState('')
  const [customEndDate, setCustomEndDate] = useState('')
  const [selectedRoom, setSelectedRoom] = useState('ALL')
  const [activeView, setActiveView] = useState('overview') // overview, revenue, customers, scripts, fb, ops, bookings
  const [ledgerSearch, setLedgerSearch] = useState('')
  const [ledgerFilter, setLedgerFilter] = useState('ALL') // ALL, with_deposit, with_food, game_only

  // ── Subscriptions ─────────────────────────────────────────────────────────
  useEffect(() => {
    const qPay = query(collection(db, 'payments'), orderBy('paidAt', 'desc'), limit(500))
    const unsubPay = onSnapshot(qPay, snap => {
      setPayments(snap.docs.map(d => ({ id: d.id, ...d.data() })))
      setLoading(false)
    }, () => setLoading(false))

    const qBook = query(collection(db, 'bookings'), orderBy('createdAt', 'desc'), limit(300))
    const unsubBook = onSnapshot(qBook, snap => {
      setBookings(snap.docs.map(d => ({ id: d.id, ...d.data() })))
    }, () => {})

    const unsubEval = onSnapshot(collection(db, 'evaluations'), snap => {
      setEvalList(snap.docs.map(d => ({ id: d.id, ...d.data() })))
    }, () => {})

    return () => {
      unsubPay()
      unsubBook()
      unsubEval()
    }
  }, [])

  // ── Report CSV Generator (Accounting & F&B Templates) ────────────────────
  const [reportOpen, setReportOpen] = useState(false)
  const [reportScope, setReportScope] = useState('month') // 'month' | 'slicer' | 'all'
  const [reportType, setReportType] = useState('accounting') // 'accounting' | 'fb'
  const [fbExportMode, setFbExportMode] = useState('summary') // 'summary' | 'detailed'
  const nowR = new Date()
  const [reportMonth, setReportMonth] = useState(nowR.getMonth())
  const [reportYear,  setReportYear]  = useState(nowR.getFullYear())
  const [reportLoading, setReportLoading] = useState(false)

  const generateReport = async () => {
    setReportLoading(true)
    try {
      let records = []
      if (reportScope === 'slicer') {
        records = [...filteredPayments]
      } else if (reportScope === 'all') {
        const snap = await getDocs(query(collection(db, 'payments'), orderBy('paidAt', 'asc')))
        records = snap.docs.map(d => ({ id: d.id, ...d.data() }))
      } else {
        const start = new Date(reportYear, reportMonth, 1)
        const end   = new Date(reportYear, reportMonth + 1, 1)
        const q = query(
          collection(db, 'payments'),
          where('paidAt', '>=', Timestamp.fromDate(start)),
          where('paidAt', '<',  Timestamp.fromDate(end)),
          orderBy('paidAt', 'asc')
        )
        const snap = await getDocs(q)
        records = snap.docs.map(d => ({ id: d.id, ...d.data() }))
        if (records.length === 0 && payments.length > 0) {
          records = payments.filter(p => {
            const dt = p.openAt?.toDate?.() || (p.openAt?.seconds ? new Date(p.openAt.seconds * 1000) : (p.openAt ? new Date(p.openAt) : null)) ||
                       p.paidAt?.toDate?.() || (p.paidAt?.seconds ? new Date(p.paidAt.seconds * 1000) : (p.paidAt ? new Date(p.paidAt) : null))
            if (!dt) return false
            return dt.getFullYear() === reportYear && dt.getMonth() === reportMonth
          }).sort((a, b) => {
            const da = a.openAt?.toDate?.() || a.paidAt?.toDate?.() || new Date(0)
            const db = b.openAt?.toDate?.() || b.paidAt?.toDate?.() || new Date(0)
            return da - db
          })
        }
      }

      if (records.length === 0) {
        alert('ไม่พบข้อมูลการชำระเงินในช่วงเวลาที่เลือก')
        setReportLoading(false)
        return
      }

      const DAYS_OF_WEEK = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT']
      const MONTHS_EN = [
        'January', 'February', 'March', 'April', 'May', 'June',
        'July', 'August', 'September', 'October', 'November', 'December'
      ]
      const pad2 = n => String(n).padStart(2, '0')
      const ROOM_MAP = {
        '1. Under the Sea (Room 1)': 'UN', '2. Classic (Room 2)': 'CN', '3. Japan (Room 3)': 'JP',
        '4. Cyberpunk (Room 4)': 'PJ', '5. Godfather (Room 5)': 'GH', '6. European (Room 6)': 'EU',
        '7. Magic Academy (Room 7)': 'MG', 'VIP 1': 'VIP1', 'VIP 2': 'VIP2', 'Lobby': 'LB',
        'Chinese Room': 'CN', 'Ghost Room': 'GH', 'Europe Room': 'EU',
        'Japanese Room': 'JP', 'Projector Room': 'PJ', 'Projection Room': 'PJ',
        'Chinese DM': 'CN', 'Europe DM': 'EU', 'Ghost DM': 'GH', 'Japanese DM': 'JP',
        '5 Floor': '5F', 'Waiting Area 1': 'WA1', 'Waiting Area 2': 'WA2',
        '404 Bar': '404', 'Yang': 'Yang', 'Thai DM': 'Thai',
      }

      const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`
      const csvRow = arr => arr.map(esc).join(',')
      const fileSuffix = reportScope === 'month'
        ? `${reportYear}_${String(reportMonth + 1).padStart(2, '0')}`
        : reportScope === 'slicer' ? 'Filtered_Slicer' : 'All_Time'

      // ── TYPE A: F&B REPORT (FOOD & BEVERAGE) ─────────────────────────────
      if (reportType === 'fb') {
        if (fbExportMode === 'summary') {
          // ── F&B Summary by Menu Item ──
          const map = {}
          let totalFbRevenue = 0
          records.forEach(p => {
            const items = (Array.isArray(p.foodItems) && p.foodItems.length > 0)
              ? p.foodItems
              : (Array.isArray(p.memberFoodHistory) ? p.memberFoodHistory : [])
            items.forEach(f => {
              const name = (f.name || 'ไม่ระบุเมนู').trim()
              const q = f.qty || 1
              const unit = f.totalPrice ?? f.price ?? 0
              const rev = unit * q
              if (!map[name]) {
                map[name] = { name, qty: 0, revenue: 0, unitPrice: unit, orderCount: 0 }
              }
              map[name].qty += q
              map[name].revenue += rev
              map[name].orderCount += 1
              totalFbRevenue += rev
            })
          })

          const sortedItems = Object.values(map).sort((a, b) => b.revenue - a.revenue)
          const fbHeaders = [
            '#',
            'ชื่อเมนูอาหาร / เครื่องดื่ม',
            'ราคาต่อหน่วย (บาท)',
            'จำนวนที่ขายได้ (ชิ้น)',
            'ยอดขายรวม (บาท)',
            'สัดส่วนยอด F&B (%)'
          ]
          const fbRows = sortedItems.map((item, idx) => {
            const sharePct = totalFbRevenue > 0 ? ((item.revenue / totalFbRevenue) * 100).toFixed(1) + '%' : '0%'
            return [
              idx + 1,
              item.name,
              item.unitPrice,
              item.qty,
              item.revenue,
              sharePct,
            ]
          })

          // Summary total row
          const totalQty = sortedItems.reduce((s, it) => s + it.qty, 0)
          fbRows.push(['', 'รวมยอดจำหน่าย F&B ทั้งสิ้น', '', totalQty, totalFbRevenue, '100%'])

          const csv = '\ufeff' + [fbHeaders, ...fbRows].map(csvRow).join('\r\n')
          const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
          const url  = URL.createObjectURL(blob)
          const a    = document.createElement('a')
          a.href = url
          a.download = `SoFun_FB_Summary_${fileSuffix}.csv`
          a.click()
          URL.revokeObjectURL(url)
          setReportOpen(false)
          return
        } else {
          // ── F&B Detailed Itemized Transactions ──
          const detailedRows = []
          records.forEach(p => {
            const dt = p.openAt?.toDate?.() || (p.openAt?.seconds ? new Date(p.openAt.seconds * 1000) : (p.openAt ? new Date(p.openAt) : null)) ||
                       p.paidAt?.toDate?.() || (p.paidAt?.seconds ? new Date(p.paidAt.seconds * 1000) : (p.paidAt ? new Date(p.paidAt) : null))
            const dayBadge = (dt && !isNaN(dt.getTime())) ? DAYS_OF_WEEK[dt.getDay()] : ''
            const timeStr = (dt && !isNaN(dt.getTime()))
              ? `${dt.getDate()} ${MONTHS_EN[dt.getMonth()]} ${dt.getFullYear()} | ${pad2(dt.getHours())}:${pad2(dt.getMinutes())}`
              : ''
            const cleanDm = (p.dm || '')
              .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE00}-\u{FE0F}]/gu, '')
              .replace(/\bdm\s*:?\s*/gi, '')
              .trim()
            const cleanRoom = ROOM_MAP[p.room] || p.room || ''

            const items = (Array.isArray(p.foodItems) && p.foodItems.length > 0)
              ? p.foodItems
              : (Array.isArray(p.memberFoodHistory) ? p.memberFoodHistory : [])

            items.forEach(f => {
              const q = f.qty || 1
              const unit = f.totalPrice ?? f.price ?? 0
              const addons = Array.isArray(f.addons) ? f.addons.map(a => a.name || a).join(', ') : ''
              const orderedByName = f.orderedBy ? (f.orderedBy.name || f.orderedBy) : 'ทั้งโต๊ะ'
              detailedRows.push([
                detailedRows.length + 1,
                dayBadge,
                timeStr,
                cleanRoom,
                p.scriptTitle || 'ปาร์ตี้ทั่วไป',
                cleanDm,
                f.name || 'ไม่ระบุเมนู',
                addons,
                q,
                unit,
                unit * q,
                orderedByName,
                f.note || ''
              ])
            })
          })

          const fbDetailHeaders = [
            '#',
            'DATE',
            'TIME',
            'ROOM',
            'GAMES',
            'DM',
            'ชื่อเมนูอาหาร / เครื่องดื่ม',
            'ท็อปปิ้ง / Addons',
            'จำนวน (ชิ้น)',
            'ราคาต่อหน่วย (บาท)',
            'ยอดรวม (บาท)',
            'สั่งโดย',
            'โน้ต'
          ]

          const csv = '\ufeff' + [fbDetailHeaders, ...detailedRows].map(csvRow).join('\r\n')
          const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
          const url  = URL.createObjectURL(blob)
          const a    = document.createElement('a')
          a.href = url
          a.download = `SoFun_FB_Detailed_${fileSuffix}.csv`
          a.click()
          URL.revokeObjectURL(url)
          setReportOpen(false)
          return
        }
      }

      // ── TYPE B: ACCOUNTING REPORT (21 COLUMNS) ───────────────────────────
      // Fetch linked order docs for personalDiscount per member
      const orderResults = await Promise.all(records.map(async r => {
        if (!r.orderId) return null
        try {
          const os = await getDoc(doc(db, 'orders', r.orderId))
          return os.exists() ? { id: r.id, members: os.data().members || [] } : null
        } catch { return null }
      }))
      const orderMap = {}
      orderResults.forEach(o => { if (o) orderMap[o.id] = o.members })

      // ── 21 Columns exactly matching accounting Google Sheet template (Columns A through U) ──
      const h1 = [
        '#', 'DATE', 'TIME', 'DM', 'NPC', 'ROOM', 'GAMES', 'จำนวนผู้เล่น',
        'มัดจำรอบแรก', 'เก็บหน้าแคชเชียร์', 'ส่วนลดหน้าแคชเชียร์',
        'ส่วนลด/โปรฯ/หมายเหตุอื่น ๆ', '', '', '', '', '', '', '', '',
        'รวมเงินได้',
      ]
      const h2 = [
        '', '', '', '', '', '', '', '',
        '', '', '',
        'ส่วนลดเล่นฟรี', 'ชื่อ', 'ส่วนลด',
        'โปรโมชัน', 'ชื่อโปรโมชัน', 'ส่วนลด',
        'ส่วนลด Voucher', 'โค้ด Voucher', 'ส่วนลด',
        '',
      ]

      const rows = records.map((p, idx) => {
        const dt = p.openAt?.toDate?.() || (p.openAt?.seconds ? new Date(p.openAt.seconds * 1000) : (p.openAt ? new Date(p.openAt) : null)) ||
                   p.paidAt?.toDate?.() || (p.paidAt?.seconds ? new Date(p.paidAt.seconds * 1000) : (p.paidAt ? new Date(p.paidAt) : null)) ||
                   p.playedAt?.toDate?.() || (p.playedAt?.seconds ? new Date(p.playedAt.seconds * 1000) : (p.playedAt ? new Date(p.playedAt) : null))

        let dayBadge = ''
        let timeColStr = ''

        let matchedBooking = null
        if (p.bookingId) {
          matchedBooking = bookings.find(b => b.id === p.bookingId)
        }
        if (!matchedBooking && p.room && dt) {
          const pDateStr = dt.toISOString().slice(0, 10)
          matchedBooking = bookings.find(b => b.date === pDateStr && b.room === p.room && b.status !== 'cancelled')
        }

        if (dt && !isNaN(dt.getTime())) {
          dayBadge = DAYS_OF_WEEK[dt.getDay()]

          let timeRange = ''
          if (matchedBooking?.timeSlot) {
            timeRange = matchedBooking.timeSlot.trim()
          } else if (matchedBooking?.time && matchedBooking.time.includes('-')) {
            timeRange = matchedBooking.time.trim()
          } else {
            const openDt = p.openAt?.toDate?.() || (p.openAt?.seconds ? new Date(p.openAt.seconds * 1000) : null)
            const paidDt = p.paidAt?.toDate?.() || (p.paidAt?.seconds ? new Date(p.paidAt.seconds * 1000) : null)
            if (openDt && paidDt && (paidDt.getTime() - openDt.getTime() >= 30 * 60 * 1000)) {
              timeRange = `${pad2(openDt.getHours())}:${pad2(openDt.getMinutes())}-${pad2(paidDt.getHours())}:${pad2(paidDt.getMinutes())}`
            } else if (matchedBooking?.time) {
              const bt = matchedBooking.time.trim()
              const [bh, bm] = bt.split(':').map(Number)
              const endH = (bh + 5) % 24
              timeRange = `${bt}-${pad2(endH)}:${pad2(bm || 0)}`
            } else if (openDt) {
              const sh = openDt.getHours()
              const sm = openDt.getMinutes()
              const eh = (sh + 5) % 24
              timeRange = `${pad2(sh)}:${pad2(sm)}-${pad2(eh)}:${pad2(sm)}`
            } else if (paidDt) {
              const eh = paidDt.getHours()
              const em = paidDt.getMinutes()
              const sh = (eh - 5 + 24) % 24
              timeRange = `${pad2(sh)}:${pad2(em)}-${pad2(eh)}:${pad2(em)}`
            } else {
              timeRange = '13:00-18:00'
            }
          }

          timeColStr = `${dt.getDate()} ${MONTHS_EN[dt.getMonth()]} ${dt.getFullYear()} | ${timeRange}`
        }

        const cleanDm = (p.dm || '')
          .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE00}-\u{FE0F}]/gu, '')
          .replace(/\bdm\s*:?\s*/gi, '')
          .trim()

        const cleanNpc = (p.npc || '')
          .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE00}-\u{FE0F}]/gu, '')
          .replace(/\bdm\s*:?\s*/gi, '')
          .replace(/\s*,\s*/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()

        const cleanRoom = ROOM_MAP[p.room] || p.room || ''

        const orderMembers = (orderMap[p.id] && orderMap[p.id].length > 0)
          ? orderMap[p.id]
          : (Array.isArray(p.memberBills) && p.memberBills.length > 0)
            ? p.memberBills
            : (Array.isArray(p.members) ? p.members : [])

        const freeMembers = orderMembers.filter(m => (Number(m.personalDiscount) || 0) > 0)
        const freeTotal = freeMembers.reduce((s, m) => s + (Number(m.personalDiscount) || 0), 0)
        const freeNames = freeMembers.map(m => {
          const n = (m.name || '').trim()
          return n.split(' ')[0] || n
        }).filter(Boolean).join(' ')

        let freeType = ''
        if (freeMembers.length > 0) {
          const notes = freeMembers.map(m => m.personalDiscountNote || '').filter(Boolean)
          if (notes.some(n => n.includes('พนักงาน') || n.toLowerCase().includes('staff'))) {
            freeType = 'พนักงานเล่น'
          } else if (notes.some(n => n.includes('1 ปี') || n.includes('1ปี'))) {
            freeType = 'เล่นฟรี 1 ปี'
          } else if (notes.some(n => n.includes('ครึ่งปี'))) {
            freeType = 'เล่นฟรีครึ่งปี'
          } else if (notes.length > 0) {
            freeType = notes.join(', ')
          } else {
            freeType = 'พนักงานเล่น'
          }
        }

        const promoDisc = Number(p.discount?.applied || (typeof p.discount === 'number' ? p.discount : 0))
        let promoCategory = ''
        let promoName = (p.promoName || '').trim()
        if (promoDisc > 0 || promoName) {
          const lower = promoName.toLowerCase()
          if (lower.includes('เดือน') || lower.includes('30%') || lower.includes('ปี') || lower.includes('ประจำ')) {
            promoCategory = 'โปรประจำเดือน'
          } else if (promoName) {
            promoCategory = 'โปรอื่น ๆ'
          } else {
            promoCategory = 'โปรประจำเดือน'
          }
          if (!promoName) {
            promoName = 'โปรโมชัน'
          }
        }

        const voucherDisc = Number(p.voucherDiscount || 0)
        const voucherCode = p.voucherCode || ''
        const voucherType = p.voucherType || (voucherCode ? 'Voucher' : '')

        const totalDiscount = freeTotal + promoDisc + voucherDisc
        const advDeposit = computePaymentDeposit(p, bookings, allGames)
        const cashierTot = Number(p.grandTotal || 0)
        const realTot = cashierTot + advDeposit
        const playerCount = (p.members?.length) || 1

        return [
          idx + 1,
          dayBadge,
          timeColStr,
          cleanDm,
          cleanNpc,
          cleanRoom,
          p.scriptTitle || '',
          playerCount,
          advDeposit,
          cashierTot,
          totalDiscount,
          freeType,
          freeNames,
          freeTotal > 0 ? freeTotal : '',
          promoCategory,
          promoName,
          promoDisc > 0 ? promoDisc : '',
          voucherType,
          voucherCode,
          voucherDisc > 0 ? voucherDisc : '',
          realTot,
        ]
      })

      const csv = '\ufeff' + [h1, h2, ...rows].map(csvRow).join('\r\n')
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
      const url  = URL.createObjectURL(blob)
      const a    = document.createElement('a')
      a.href = url
      a.download = `SoFun_Accounting_Report_${fileSuffix}.csv`
      a.click()
      URL.revokeObjectURL(url)
      setReportOpen(false)
    } catch (e) {
      alert('เกิดข้อผิดพลาด: ' + e.message)
    } finally {
      setReportLoading(false)
    }
  }

  const MONTHS_TH = ['มกราคม','กุมภาพันธ์','มีนาคม','เมษายน','พฤษภาคม','มิถุนายน','กรกฎาคม','สิงหาคม','กันยายน','ตุลาคม','พฤศจิกายน','ธันวาคม']

  // ── Power BI Time Filter Calculation ──────────────────────────────────────
  const now = new Date()

  const getFilterStartDate = (r) => {
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
    if (r === 'today') return today
    if (r === '7d') return new Date(today.getTime() - 6 * 86400000)
    if (r === '14d') return new Date(today.getTime() - 13 * 86400000)
    if (r === '30d') return new Date(today.getTime() - 29 * 86400000)
    if (r === 'mtd') return new Date(now.getFullYear(), now.getMonth(), 1)
    if (r === '90d') return new Date(today.getTime() - 89 * 86400000)
    return new Date(0)
  }

  const { filterStartDate, filterEndDate } = useMemo(() => {
    if (timeRange === 'custom') {
      const s = customStartDate ? new Date(`${customStartDate}T00:00:00`) : new Date(0)
      const e = customEndDate ? new Date(`${customEndDate}T23:59:59.999`) : new Date(8640000000000000)
      return { filterStartDate: s, filterEndDate: e }
    }
    return {
      filterStartDate: getFilterStartDate(timeRange),
      filterEndDate: new Date(8640000000000000),
    }
  }, [timeRange, customStartDate, customEndDate])

  const startDate = filterStartDate
  const endDate = filterEndDate

  // Available Rooms from payments + bookings
  const availableRooms = useMemo(() => {
    const s = new Set()
    payments.forEach(p => { if (p.room) s.add(p.room) })
    bookings.forEach(b => { if (b.room) s.add(b.room) })
    return Array.from(s).sort()
  }, [payments, bookings])

  // Filtered Payments Dataset with Full Economics Breakdown
  const filteredPayments = useMemo(() => {
    return payments
      .filter(p => {
        const d = p.openAt?.toDate?.() || (p.openAt?.seconds ? new Date(p.openAt.seconds * 1000) : (p.openAt ? new Date(p.openAt) : null)) ||
                  p.playedAt?.toDate?.() || (p.playedAt?.seconds ? new Date(p.playedAt.seconds * 1000) : (p.playedAt ? new Date(p.playedAt) : null)) ||
                  p.paidAt?.toDate?.() || (p.paidAt ? new Date(p.paidAt) : null)
        if (!d) return false
        if (d < filterStartDate || d > filterEndDate) return false
        if (selectedRoom !== 'ALL' && p.room !== selectedRoom) return false
        return true
      })
      .map(p => {
        const advanceDeposit = computePaymentDeposit(p, bookings, allGames)
        const cashierTotal = Number(p.grandTotal || 0)
        const realGrandTotal = cashierTotal + advanceDeposit
        const gameCashier = Number(p.gameTotal || 0)
        const trueGameRevenue = gameCashier + advanceDeposit
        const foodRevenue = Number(p.foodTotal || 0)
        const discountAmount = Number(p.discount?.applied || 0) + (Array.isArray(p.members) ? p.members.reduce((s, m) => s + (Number(m.personalDiscount) || 0), 0) : 0)
        return {
          ...p,
          advanceDeposit,
          cashierTotal,
          realGrandTotal,
          gameCashier,
          trueGameRevenue,
          foodRevenue,
          discountAmount,
        }
      })
  }, [payments, bookings, allGames, filterStartDate, filterEndDate, selectedRoom])

  // Filtered Bookings Dataset
  const filteredBookings = useMemo(() => {
    return bookings.filter(b => {
      const d = b.createdAt?.toDate?.() || (b.createdAt?.seconds ? new Date(b.createdAt.seconds * 1000) : null) || (b.date ? new Date(b.date) : null)
      if (!d) return false
      if (d < filterStartDate || d > filterEndDate) return false
      if (selectedRoom !== 'ALL' && b.room !== selectedRoom) return false
      return true
    })
  }, [bookings, filterStartDate, filterEndDate, selectedRoom])

  // Filtered Evaluations Dataset
  const filteredEvals = useMemo(() => {
    return evalList.filter(e => {
      const d = e.createdAt?.toDate?.() || (e.createdAt?.seconds ? new Date(e.createdAt.seconds * 1000) : null)
      if (d && (d < filterStartDate || d > filterEndDate)) return false
      if (selectedRoom !== 'ALL' && e.room !== selectedRoom) return false
      return true
    })
  }, [evalList, filterStartDate, filterEndDate, selectedRoom])

  // ── Executive Business KPI Metrics ────────────────────────────────────────
  const totalCashierRevenue = useMemo(() => filteredPayments.reduce((s, p) => s + (p.cashierTotal || 0), 0), [filteredPayments])
  const totalAdvanceDeposit = useMemo(() => filteredPayments.reduce((s, p) => s + (p.advanceDeposit || 0), 0), [filteredPayments])
  const totalRealRevenue    = useMemo(() => filteredPayments.reduce((s, p) => s + (p.realGrandTotal || 0), 0), [filteredPayments])
  const totalRevenue        = totalRealRevenue // Main business revenue includes deposit
  const totalTrueGameRevenue = useMemo(() => filteredPayments.reduce((s, p) => s + (p.trueGameRevenue || 0), 0), [filteredPayments])
  const totalGameCashier    = useMemo(() => filteredPayments.reduce((s, p) => s + (p.gameCashier || 0), 0), [filteredPayments])
  const gameRevenue         = totalTrueGameRevenue
  const foodRevenue         = useMemo(() => filteredPayments.reduce((s, p) => s + (p.foodRevenue || 0), 0), [filteredPayments])
  const totalDiscounts      = useMemo(() => filteredPayments.reduce((s, p) => s + (p.discountAmount || 0), 0), [filteredPayments])
  const totalSessions       = filteredPayments.length
  const totalPlayers        = useMemo(() => filteredPayments.reduce((s, p) => s + (p.members?.length || 0), 0), [filteredPayments])

  const arps = totalSessions > 0 ? Math.round(totalRealRevenue / totalSessions) : 0
  const arpu = totalPlayers > 0 ? Math.round(totalRealRevenue / totalPlayers) : 0
  const avgPartySize = totalSessions > 0 ? (totalPlayers / totalSessions).toFixed(1) : '0'

  const fbSessionsCount = useMemo(() => filteredPayments.filter(p => (p.foodRevenue || 0) > 0).length, [filteredPayments])
  const fbAttachmentRate = totalSessions > 0 ? Math.round((fbSessionsCount / totalSessions) * 100) : 0
  const avgFbPerSession  = totalSessions > 0 ? Math.round(foodRevenue / totalSessions) : 0

  const depositSharePct = totalRealRevenue > 0 ? Math.round((totalAdvanceDeposit / totalRealRevenue) * 100) : 0
  const cashierSharePct = totalRealRevenue > 0 ? 100 - depositSharePct : 0
  const gameSharePct    = totalRealRevenue > 0 ? Math.round((gameRevenue / totalRealRevenue) * 100) : 0
  const foodSharePct    = totalRealRevenue > 0 ? 100 - gameSharePct : 0

  // Previous Period Revenue Delta Calculation
  const revenueGrowth = useMemo(() => {
    if (timeRange === 'all') return null
    const effectiveEnd = filterEndDate.getTime() > now.getTime() ? now.getTime() : filterEndDate.getTime()
    const duration = effectiveEnd - filterStartDate.getTime()
    if (duration <= 0) return null
    const prevStart = new Date(filterStartDate.getTime() - duration)
    const prevEnd = filterStartDate
    const prevPay = payments.filter(p => {
      const d = p.paidAt?.toDate?.() || (p.paidAt ? new Date(p.paidAt) : null)
      if (!d) return false
      if (selectedRoom !== 'ALL' && p.room !== selectedRoom) return false
      return d >= prevStart && d < prevEnd
    })
    const prevRev = prevPay.reduce((s, p) => s + (p.grandTotal || 0) + computePaymentDeposit(p, bookings, allGames), 0)
    if (prevRev === 0) return totalRealRevenue > 0 ? 100 : 0
    return Number((((totalRealRevenue - prevRev) / prevRev) * 100).toFixed(1))
  }, [payments, bookings, allGames, timeRange, filterStartDate, filterEndDate, now, selectedRoom, totalRealRevenue])

  // CSAT Ratings
  const avgGameScore = useMemo(() => {
    if (filteredEvals.length === 0) return '5.0'
    const s = filteredEvals.reduce((acc, e) => acc + (Number(e.gameRating) || 0), 0)
    return (s / filteredEvals.length).toFixed(1)
  }, [filteredEvals])

  const avgDmScore = useMemo(() => {
    if (filteredEvals.length === 0) return '5.0'
    const s = filteredEvals.reduce((acc, e) => acc + (Number(e.dmRating) || 0), 0)
    return (s / filteredEvals.length).toFixed(1)
  }, [filteredEvals])

  // Booking Funnel Metrics
  const totalBookingsCount = filteredBookings.length
  const lockedBookings = filteredBookings.filter(b => b.status === 'locked' || b.status === 'completed').length
  const confirmedBookings = filteredBookings.filter(b => b.status === 'confirmed').length
  const waitingBookings = filteredBookings.filter(b => b.status === 'waiting_deposit' || !b.status).length
  const collapsedBookings = filteredBookings.filter(b => b.status === 'collapsed' || b.status === 'cancelled').length
  const bookingLockRate = totalBookingsCount > 0 ? Math.round(((lockedBookings + confirmedBookings) / totalBookingsCount) * 100) : 0
  const totalDepositCollected = filteredBookings.reduce((sum, b) => {
    const paidM = b.members?.filter(m => m.paidDeposit)?.length || 0
    const emptyPaid = b.paidEmptySeats?.length || 0
    const depositEach = Number(b.depositAmount || 0)
    return sum + ((paidM + emptyPaid) * depositEach)
  }, 0)

  // ── Daily Trend Chart Data ────────────────────────────────────────────────
  const trendDaysCount = timeRange === 'today' ? 1 : timeRange === '7d' ? 7 : timeRange === '14d' ? 14 : timeRange === '30d' ? 30 : timeRange === 'mtd' ? Math.max(7, now.getDate()) : 30

  const dailyTrendData = useMemo(() => {
    const daysArr = Array.from({ length: trendDaysCount }, (_, i) => {
      return new Date(now.getFullYear(), now.getMonth(), now.getDate() - (trendDaysCount - 1 - i))
    })
    return daysArr.map(d => {
      const ds = new Date(d.getFullYear(), d.getMonth(), d.getDate())
      const de = new Date(ds.getTime() + 86400000)
      const dp = filteredPayments.filter(p => {
        const pd = p.openAt?.toDate?.() || (p.openAt?.seconds ? new Date(p.openAt.seconds * 1000) : (p.openAt ? new Date(p.openAt) : null)) ||
                   p.playedAt?.toDate?.() || (p.playedAt?.seconds ? new Date(p.playedAt.seconds * 1000) : (p.playedAt ? new Date(p.playedAt) : null)) ||
                   p.paidAt?.toDate?.() || (p.paidAt ? new Date(p.paidAt) : null)
        return pd && pd >= ds && pd < de
      })
      const gTot = dp.reduce((s, p) => s + (p.trueGameRevenue || 0), 0)
      const depTot = dp.reduce((s, p) => s + (p.advanceDeposit || 0), 0)
      const cashGameTot = dp.reduce((s, p) => s + (p.gameCashier || 0), 0)
      const fTot = dp.reduce((s, p) => s + (p.foodRevenue || 0), 0)
      const cashTot = dp.reduce((s, p) => s + (p.cashierTotal || 0), 0)
      const realTot = dp.reduce((s, p) => s + (p.realGrandTotal || 0), 0)
      return {
        date: `${d.getDate()}/${d.getMonth() + 1}`,
        fullDate: d.toLocaleDateString('th-TH', { day: 'numeric', month: 'short' }),
        'ค่าเกม': gTot,
        'มัดจำ': depTot,
        'ค่าเกมแคชเชียร์': cashGameTot,
        'ค่าอาหาร': fTot,
        'เก็บหน้าแคชเชียร์': cashTot,
        'รายได้รวม': realTot,
        'รอบเล่น': dp.length,
        'ผู้เล่น': dp.reduce((s, p) => s + (p.members?.length || 0), 0),
      }
    })
  }, [filteredPayments, trendDaysCount])

  // ── Revenue Mix Pie Data ──────────────────────────────────────────────────
  const pieData = useMemo(() => [
    { name: 'มัดจำล่วงหน้า', value: totalAdvanceDeposit, color: '#8B5CF6' },
    { name: 'ค่าเกมหน้าแคชเชียร์', value: totalGameCashier, color: '#0078D4' },
    { name: 'ค่าอาหาร & เครื่องดื่ม', value: foodRevenue, color: '#10B981' },
  ], [totalAdvanceDeposit, totalGameCashier, foodRevenue])

  // ── Executive Stats for Separated Visuals ─────────────────────────────────
  const gameStats = useMemo(() => {
    let peakVal = 0
    let peakDate = ''
    dailyTrendData.forEach(d => {
      const v = d['ค่าเกม'] || 0
      if (v > peakVal) {
        peakVal = v
        peakDate = d.date
      }
    })
    const avg = dailyTrendData.length > 0 ? Math.round(gameRevenue / dailyTrendData.length) : 0
    return { peakVal, peakDate, avg }
  }, [dailyTrendData, gameRevenue])

  const foodStats = useMemo(() => {
    let peakVal = 0
    let peakDate = ''
    dailyTrendData.forEach(d => {
      const v = d['ค่าอาหาร'] || 0
      if (v > peakVal) {
        peakVal = v
        peakDate = d.date
      }
    })
    const avg = dailyTrendData.length > 0 ? Math.round(foodRevenue / dailyTrendData.length) : 0
    return { peakVal, peakDate, avg }
  }, [dailyTrendData, foodRevenue])

  const playerStats = useMemo(() => {
    let peakVal = 0
    let peakDate = ''
    dailyTrendData.forEach(d => {
      const v = d['ผู้เล่น'] || 0
      if (v > peakVal) {
        peakVal = v
        peakDate = d.date
      }
    })
    const avg = dailyTrendData.length > 0 ? (totalPlayers / dailyTrendData.length).toFixed(1) : '0'
    return { peakVal, peakDate, avg }
  }, [dailyTrendData, totalPlayers])

  // ── Script / Game Intelligence Matrix ─────────────────────────────────────
  const scriptMatrix = useMemo(() => {
    const map = {}
    filteredPayments.forEach(p => {
      const title = p.scriptTitle || 'ไม่ระบุชื่อสคริปต์'
      if (!map[title]) {
        const mg = allGames.find(g => (g.title && g.title.trim().toLowerCase() === title.trim().toLowerCase()) || g.id === p.scriptId)
        map[title] = {
          name: title,
          gameId: p.scriptId || mg?.id || '',
          image: mg?.image || mg?.coverUrl || '',
          difficulty: mg?.difficulty || 'ปานกลาง',
          playersStr: mg?.players || '5-7 คน',
          sessions: 0,
          players: 0,
          gameRevenue: 0,
          foodRevenue: 0,
          totalRevenue: 0,
        }
      }
      map[title].sessions += 1
      map[title].players += p.members?.length || 0
      map[title].advanceDeposit = (map[title].advanceDeposit || 0) + (p.advanceDeposit || 0)
      map[title].gameCashier = (map[title].gameCashier || 0) + (p.gameCashier || 0)
      map[title].gameRevenue += p.trueGameRevenue || 0
      map[title].foodRevenue += p.foodRevenue || 0
      map[title].cashierRevenue = (map[title].cashierRevenue || 0) + (p.cashierTotal || 0)
      map[title].totalRevenue += p.realGrandTotal || 0
    })

    Object.values(map).forEach(item => {
      const evals = evalList.filter(e => e.scriptTitle === item.name || e.scriptId === item.gameId)
      item.rating = evals.length > 0
        ? (evals.reduce((s, e) => s + (Number(e.gameRating) || 0), 0) / evals.length).toFixed(1)
        : '5.0'
      item.evalCount = evals.length
      item.arpu = item.players > 0 ? Math.round(item.totalRevenue / item.players) : 0
      item.revShare = totalRevenue > 0 ? Math.round((item.totalRevenue / totalRevenue) * 100) : 0
    })

    return Object.values(map).sort((a, b) => b.totalRevenue - a.totalRevenue)
  }, [filteredPayments, allGames, evalList, totalRevenue])

  // ── F&B Product Performance Matrix ────────────────────────────────────────
  const foodMatrix = useMemo(() => {
    const map = {}
    filteredPayments.forEach(p => {
      const items = (Array.isArray(p.foodItems) && p.foodItems.length > 0)
        ? p.foodItems
        : (Array.isArray(p.memberFoodHistory) ? p.memberFoodHistory : [])
      items.forEach(f => {
        const name = (f.name || 'ไม่ระบุเมนู').trim()
        const unit = f.totalPrice ?? f.price ?? 0
        if (!map[name]) {
          map[name] = { name, qty: 0, revenue: 0, avgPrice: unit }
        }
        const q = f.qty || 1
        map[name].qty += q
        map[name].revenue += unit * q
      })
    })
    return Object.values(map).sort((a, b) => b.revenue - a.revenue)
  }, [filteredPayments])

  // ── Peak Hours Distribution ───────────────────────────────────────────────
  const peakHoursData = useMemo(() => {
    const slots = [
      { hour: '11:00', label: '11:00-12:00', sessions: 0, revenue: 0 },
      { hour: '13:00', label: '13:00-14:00', sessions: 0, revenue: 0 },
      { hour: '14:00', label: '14:00-15:00', sessions: 0, revenue: 0 },
      { hour: '15:00', label: '15:00-16:00', sessions: 0, revenue: 0 },
      { hour: '16:00', label: '16:00-17:00', sessions: 0, revenue: 0 },
      { hour: '17:00', label: '17:00-18:00', sessions: 0, revenue: 0 },
      { hour: '18:00', label: '18:00-19:00', sessions: 0, revenue: 0 },
      { hour: '19:00', label: '19:00-20:00', sessions: 0, revenue: 0 },
      { hour: '20:00+', label: '20:00 เป็นต้นไป', sessions: 0, revenue: 0 },
    ]

    filteredPayments.forEach(p => {
      const dt = p.openAt?.toDate?.() || p.paidAt?.toDate?.() || null
      if (!dt) return
      const h = dt.getHours()
      let s = slots[slots.length - 1]
      if (h <= 12) s = slots[0]
      else if (h === 13) s = slots[1]
      else if (h === 14) s = slots[2]
      else if (h === 15) s = slots[3]
      else if (h === 16) s = slots[4]
      else if (h === 17) s = slots[5]
      else if (h === 18) s = slots[6]
      else if (h === 19) s = slots[7]
      s.sessions += 1
      s.revenue += p.grandTotal || 0
    })

    return slots
  }, [filteredPayments])

  // ── Room Utilization ──────────────────────────────────────────────────────
  const roomMatrix = useMemo(() => {
    const map = {}
    filteredPayments.forEach(p => {
      const r = p.room || 'ไม่ระบุห้อง'
      if (!map[r]) map[r] = { name: r, sessions: 0, players: 0, revenue: 0 }
      map[r].sessions += 1
      map[r].players += p.members?.length || 0
      map[r].revenue += p.grandTotal || 0
    })
    return Object.values(map).sort((a, b) => b.revenue - a.revenue)
  }, [filteredPayments])

  // ── DM Performance Ledger ─────────────────────────────────────────────────
  const dmMatrix = useMemo(() => {
    const map = {}
    filteredPayments.forEach(p => {
      const dm = p.dm || 'ไม่ระบุ DM'
      if (!map[dm]) map[dm] = { name: dm, sessions: 0, players: 0, revenue: 0 }
      map[dm].sessions += 1
      map[dm].players += p.members?.length || 0
      map[dm].revenue += p.grandTotal || 0
    })

    Object.values(map).forEach(item => {
      const evals = evalList.filter(e => e.dm && (e.dm.toLowerCase().includes(item.name.toLowerCase()) || item.name.toLowerCase().includes(e.dm.toLowerCase())))
      item.rating = evals.length > 0
        ? (evals.reduce((s, e) => s + (Number(e.dmRating) || 0), 0) / evals.length).toFixed(1)
        : '5.0'
      item.evalCount = evals.length
    })

    return Object.values(map).sort((a, b) => b.sessions - a.sessions)
  }, [filteredPayments, evalList])

  // ── Customer Behavior & Multi-Dimensional Intelligence Matrix ─────────────
  const customerAnalytics = useMemo(() => {
    // 1. Build member lookup map from registered members
    const memberProfileMap = new Map()
    members.forEach(m => {
      if (m.id) memberProfileMap.set(m.id, m)
      if (m.uid) memberProfileMap.set(m.uid, m)
    })

    // 2. Build lifetime player stats from ALL payments
    const lifetimeMap = new Map()
    payments.forEach(p => {
      const pDate = p.paidAt?.toDate?.() || (p.paidAt ? new Date(p.paidAt) : null) || (p.openAt?.toDate?.() || null)
      const pMembers = Array.isArray(p.members) ? p.members : []
      const bills = p.memberBills || {}
      const paymentsMap = p.memberPayments || {}

      pMembers.forEach(m => {
        const uid = m.uid || m.name || 'unknown'
        if (!lifetimeMap.has(uid)) {
          const prof = memberProfileMap.get(uid) || {}
          lifetimeMap.set(uid, {
            uid,
            name: m.name || prof.nickname || prof.firstname || prof.name || 'ลูกค้า',
            avatar: m.avatar || prof.pictureUrl || prof.avatar || '',
            tier: prof.tier || 'ทั่วไป',
            points: prof.points || 0,
            tel: prof.tel_no || '',
            sessionsCount: 0,
            totalSpend: 0,
            gameSpend: 0,
            foodSpend: 0,
            firstVisitDate: pDate,
            lastVisitDate: pDate,
            playedScripts: new Set(),
            playedGenres: new Set(),
            visits: [],
          })
        }

        const player = lifetimeMap.get(uid)
        player.sessionsCount += 1

        let pSpend = 0
        let pGameSpend = 0
        let pFoodSpend = 0

        if (bills[uid]) {
          pSpend = Number(bills[uid].total || 0)
          pGameSpend = Number(bills[uid].gamePrice || 0)
          pFoodSpend = Number(bills[uid].foodPrice || 0)
        } else if (paymentsMap[uid]) {
          pSpend = Number(paymentsMap[uid].amount || 0)
          pGameSpend = Math.round(Number(p.gameUnitPrice || (p.gameTotal && pMembers.length ? p.gameTotal / pMembers.length : 0)))
          pFoodSpend = Math.max(0, pSpend - pGameSpend)
        } else {
          pSpend = pMembers.length > 0 ? Math.round((p.grandTotal || 0) / pMembers.length) : 0
          pGameSpend = pMembers.length > 0 ? Math.round((p.gameTotal || 0) / pMembers.length) : 0
          pFoodSpend = pMembers.length > 0 ? Math.round((p.foodTotal || 0) / pMembers.length) : 0
        }

        player.totalSpend += pSpend
        player.gameSpend += pGameSpend
        player.foodSpend += pFoodSpend

        if (p.scriptTitle) player.playedScripts.add(p.scriptTitle)

        const mg = allGames.find(g => (g.title && g.title.trim().toLowerCase() === (p.scriptTitle || '').trim().toLowerCase()) || g.id === p.scriptId)
        if (mg && Array.isArray(mg.tags)) {
          mg.tags.forEach(t => player.playedGenres.add(t))
        }

        if (pDate) {
          if (!player.firstVisitDate || pDate < player.firstVisitDate) player.firstVisitDate = pDate
          if (!player.lastVisitDate || pDate > player.lastVisitDate) player.lastVisitDate = pDate
          player.visits.push(pDate)
        }
      })
    })

    // 3. In-period player stats (from filteredPayments)
    const periodMap = new Map()
    filteredPayments.forEach(p => {
      const pDate = p.paidAt?.toDate?.() || (p.paidAt ? new Date(p.paidAt) : null) || (p.openAt?.toDate?.() || null)
      const pMembers = Array.isArray(p.members) ? p.members : []
      const bills = p.memberBills || {}
      const paymentsMap = p.memberPayments || {}

      const foodByPlayer = new Set()
      if (Array.isArray(p.foodItems)) {
        p.foodItems.forEach(item => {
          if (item.orderedBy?.uid) foodByPlayer.add(item.orderedBy.uid)
          else if (item.orderedBy?.name) foodByPlayer.add(item.orderedBy.name)
        })
      }

      pMembers.forEach(m => {
        const uid = m.uid || m.name || 'unknown'
        if (!periodMap.has(uid)) {
          const lInfo = lifetimeMap.get(uid) || {}
          const prof = memberProfileMap.get(uid) || {}
          periodMap.set(uid, {
            uid,
            name: m.name || prof.nickname || prof.firstname || prof.name || 'ลูกค้า',
            avatar: m.avatar || prof.pictureUrl || prof.avatar || '',
            tier: prof.tier || 'ทั่วไป',
            points: prof.points || 0,
            lifetimeSessions: lInfo.sessionsCount || 1,
            lifetimeSpend: lInfo.totalSpend || 0,
            firstVisitDate: lInfo.firstVisitDate,
            lastVisitDate: lInfo.lastVisitDate,
            isNew: lInfo.firstVisitDate && lInfo.firstVisitDate >= startDate,
            sessionsCount: 0,
            totalSpend: 0,
            gameSpend: 0,
            foodSpend: 0,
            hasOrderedFood: false,
            scripts: [],
          })
        }

        const pData = periodMap.get(uid)
        pData.sessionsCount += 1

        let pSpend = 0
        let pGameSpend = 0
        let pFoodSpend = 0

        if (bills[uid]) {
          pSpend = Number(bills[uid].total || 0)
          pGameSpend = Number(bills[uid].gamePrice || 0)
          pFoodSpend = Number(bills[uid].foodPrice || 0)
        } else if (paymentsMap[uid]) {
          pSpend = Number(paymentsMap[uid].amount || 0)
          pGameSpend = Math.round(Number(p.gameUnitPrice || (p.gameTotal && pMembers.length ? p.gameTotal / pMembers.length : 0)))
          pFoodSpend = Math.max(0, pSpend - pGameSpend)
        } else {
          pSpend = pMembers.length > 0 ? Math.round((p.grandTotal || 0) / pMembers.length) : 0
          pGameSpend = pMembers.length > 0 ? Math.round((p.gameTotal || 0) / pMembers.length) : 0
          pFoodSpend = pMembers.length > 0 ? Math.round((p.foodTotal || 0) / pMembers.length) : 0
        }

        pData.totalSpend += pSpend
        pData.gameSpend += pGameSpend
        pData.foodSpend += pFoodSpend

        if (foodByPlayer.has(uid) || (bills[uid] && bills[uid].foodPrice > 0)) {
          pData.hasOrderedFood = true
        }

        if (p.scriptTitle) pData.scripts.push(p.scriptTitle)
      })
    })

    const periodPlayersList = Array.from(periodMap.values())
    const uniquePlayersCount = periodPlayersList.length

    // Dimension 1: New vs Returning Customers
    const newCustomers = periodPlayersList.filter(p => p.isNew)
    const returningCustomers = periodPlayersList.filter(p => !p.isNew)
    const newCount = newCustomers.length
    const returningCount = returningCustomers.length
    const repeatRate = uniquePlayersCount > 0 ? Math.round((returningCount / uniquePlayersCount) * 100) : 0

    const newVsReturningData = [
      { name: 'ลูกค้าประจำ / เล่นซ้ำ', value: returningCount, color: '#0078D4', pct: repeatRate },
      { name: 'ลูกค้าใหม่ (ครั้งแรก)', value: newCount, color: '#10B981', pct: 100 - repeatRate },
    ]

    // Dimension 2: RFM Customer Segmentation (All active/historical players)
    const rfmSegments = {
      vip: { name: 'VIP แฟนพันธุ์แท้', desc: 'เล่น >= 4 รอบ หรือยอดสะสม >= ฿2,500 & มาต่อเนื่อง', color: '#7C3AED', icon: 'fa-crown', players: [], revenue: 0, strategy: 'มอบสิทธิพิเศษ VIP, ให้สิทธิ์จองรอบพิเศษก่อนใคร' },
      loyal: { name: 'ลูกค้าประจำ (Loyal)', desc: 'เล่น >= 3 รอบ & มาสม่ำเสมอใน 60 วัน', color: '#0078D4', icon: 'fa-shield-heart', players: [], revenue: 0, strategy: 'ส่งเสริมการสะสมแต้ม แนะนำบทสืบสวนระดับยาก' },
      potential: { name: 'ดาวรุ่ง (Potential)', desc: 'เล่น 2 รอบ & มีแนวโน้มชอบเล่น', color: '#10B981', icon: 'fa-chart-line-up', players: [], revenue: 0, strategy: 'มอบส่วนลดเล่นรอบที่ 3 ชวนเข้าคอมมูนิตี้หาตี้' },
      new_cust: { name: 'ลูกค้าใหม่ (New)', desc: 'เพิ่งมาเล่นครั้งแรกในช่วงที่ผ่านมา', color: '#F59E0B', icon: 'fa-user-plus', players: [], revenue: 0, strategy: 'ส่งแบบประเมิน แนะนำสคริปต์สืบคดียอดนิยม' },
      at_risk: { name: 'เริ่มห่างหาย (At Risk)', desc: 'เคยเล่นหลายรอบ แต่ไม่มาเกิน 45 วัน', color: '#EF4444', icon: 'fa-triangle-exclamation', players: [], revenue: 0, strategy: 'Broadcast LINE แนะนำสคริปต์ใหม่ มอบส่วนลดต้อนรับกลับ' },
      dormant: { name: 'หลับใหล (Dormant)', desc: 'ไม่ได้มาเล่นนานเกิน 90 วัน', color: '#64748B', icon: 'fa-bed', players: [], revenue: 0, strategy: 'แคมเปญ Win-back โปรฯ คืนตี้ ลดพิเศษเพื่อดึงดูดกลับมา' },
    }

    lifetimeMap.forEach(player => {
      const daysSinceLast = player.lastVisitDate ? Math.floor((now.getTime() - player.lastVisitDate.getTime()) / 86400000) : 999
      const freq = player.sessionsCount
      const spend = player.totalSpend

      let segKey = 'dormant'
      if (daysSinceLast > 90) {
        segKey = 'dormant'
      } else if (freq >= 2 && daysSinceLast > 45) {
        segKey = 'at_risk'
      } else if (freq >= 4 || spend >= 2500) {
        segKey = 'vip'
      } else if (freq >= 3) {
        segKey = 'loyal'
      } else if (freq === 2) {
        segKey = 'potential'
      } else {
        segKey = 'new_cust'
      }

      rfmSegments[segKey].players.push(player)
      rfmSegments[segKey].revenue += spend
    })

    const totalLifetimePlayers = lifetimeMap.size || 1
    const totalLifetimeRev = Array.from(lifetimeMap.values()).reduce((s, p) => s + p.totalSpend, 0) || 1

    const rfmTable = Object.entries(rfmSegments).map(([key, seg]) => ({
      key,
      name: seg.name,
      desc: seg.desc,
      color: seg.color,
      icon: seg.icon,
      count: seg.players.length,
      share: Math.round((seg.players.length / totalLifetimePlayers) * 100),
      revenue: seg.revenue,
      revShare: Math.round((seg.revenue / totalLifetimeRev) * 100),
      avgSpend: seg.players.length > 0 ? Math.round(seg.revenue / seg.players.length) : 0,
      strategy: seg.strategy,
    }))

    // Dimension 3: Play Frequency Cohort Distribution
    const frequencyCohorts = [
      { cohort: '1 รอบ (ครั้งเดียว)', min: 1, max: 1, count: 0, revenue: 0, color: '#94A3B8' },
      { cohort: '2 รอบ (เริ่มกลับมา)', min: 2, max: 2, count: 0, revenue: 0, color: '#38BDF8' },
      { cohort: '3-4 รอบ (ประจำ)', min: 3, max: 4, count: 0, revenue: 0, color: '#0078D4' },
      { cohort: '5-7 รอบ (ระดับสูง)', min: 5, max: 7, count: 0, revenue: 0, color: '#7C3AED' },
      { cohort: '8+ รอบ (เซียนคดี)', min: 8, max: 9999, count: 0, revenue: 0, color: '#F59E0B' },
    ]

    lifetimeMap.forEach(player => {
      const f = player.sessionsCount
      const c = frequencyCohorts.find(co => f >= co.min && f <= co.max)
      if (c) {
        c.count += 1
        c.revenue += player.totalSpend
      }
    })

    // Dimension 4: Day-of-Week Behavior (จันทร์ - อาทิตย์)
    const dayBehavior = [
      { dayIndex: 1, day: 'จันทร์', sessions: 0, players: 0, revenue: 0, isWeekend: false },
      { dayIndex: 2, day: 'อังคาร', sessions: 0, players: 0, revenue: 0, isWeekend: false },
      { dayIndex: 3, day: 'พุธ', sessions: 0, players: 0, revenue: 0, isWeekend: false },
      { dayIndex: 4, day: 'พฤหัสฯ', sessions: 0, players: 0, revenue: 0, isWeekend: false },
      { dayIndex: 5, day: 'ศุกร์', sessions: 0, players: 0, revenue: 0, isWeekend: true },
      { dayIndex: 6, day: 'เสาร์', sessions: 0, players: 0, revenue: 0, isWeekend: true },
      { dayIndex: 0, day: 'อาทิตย์', sessions: 0, players: 0, revenue: 0, isWeekend: true },
    ]

    filteredPayments.forEach(p => {
      const dt = p.paidAt?.toDate?.() || (p.paidAt ? new Date(p.paidAt) : null) || (p.openAt?.toDate?.() || null)
      if (!dt) return
      const dIdx = dt.getDay()
      const dObj = dayBehavior.find(d => d.dayIndex === dIdx)
      if (dObj) {
        dObj.sessions += 1
        dObj.players += p.members?.length || 0
        dObj.revenue += p.grandTotal || 0
      }
    })

    const weekdayRev = dayBehavior.filter(d => !d.isWeekend).reduce((s, d) => s + d.revenue, 0)
    const weekendRev = dayBehavior.filter(d => d.isWeekend).reduce((s, d) => s + d.revenue, 0)
    const totalDayRev = weekdayRev + weekendRev || 1
    const weekdayPct = Math.round((weekdayRev / totalDayRev) * 100)
    const weekendPct = 100 - weekdayPct

    // Dimension 5: Time-of-Day Slots (ช่วงเวลาที่ชอบมาเล่น)
    const timeSlots = [
      { slot: 'บ่าย (12:00 - 16:59)', icon: 'fa-sun', sessions: 0, players: 0, revenue: 0, color: '#F59E0B' },
      { slot: 'เย็น (17:00 - 19:59)', icon: 'fa-cloud-sun', sessions: 0, players: 0, revenue: 0, color: '#0078D4' },
      { slot: 'ดึก (20:00 เป็นต้นไป)', icon: 'fa-moon', sessions: 0, players: 0, revenue: 0, color: '#7C3AED' },
    ]

    filteredPayments.forEach(p => {
      const dt = p.openAt?.toDate?.() || p.paidAt?.toDate?.() || null
      if (!dt) return
      const h = dt.getHours()
      let idx = 0
      if (h >= 20 || h < 4) idx = 2
      else if (h >= 17) idx = 1
      else idx = 0

      timeSlots[idx].sessions += 1
      timeSlots[idx].players += p.members?.length || 0
      timeSlots[idx].revenue += p.grandTotal || 0
    })

    // Dimension 6: Party Size Dynamics (ขนาดกลุ่มที่ชอบมาเล่น)
    const partySizeGroups = [
      { label: 'ตี้เล็ก (4 - 5 คน)', desc: 'บทกระชับ หรือเฉพาะกลุ่มเพื่อนสนิท', min: 1, max: 5, sessions: 0, players: 0, revenue: 0, color: '#38BDF8' },
      { label: 'ตี้มาตรฐาน (6 - 7 คน)', desc: 'ขนาดตี้ยอดนิยมสำหรับสืบคดีส่วนใหญ่', min: 6, max: 7, sessions: 0, players: 0, revenue: 0, color: '#0078D4' },
      { label: 'ตี้ใหญ่ (8+ คน)', desc: 'ปาร์ตี้อลังการ หรือเกมขยายบทพิเศษ', min: 8, max: 99, sessions: 0, players: 0, revenue: 0, color: '#7C3AED' },
    ]

    filteredPayments.forEach(p => {
      const count = p.members?.length || 0
      const group = partySizeGroups.find(g => count >= g.min && count <= g.max) || partySizeGroups[0]
      group.sessions += 1
      group.players += count
      group.revenue += p.grandTotal || 0
    })

    // Dimension 7: Payment Behavior (แยกจ่าย vs หัวหน้าตี้เลี้ยง)
    let soloOrSplitSessions = 0
    let hostOrSinglePayerSessions = 0

    filteredPayments.forEach(p => {
      const pMems = p.members?.length || 0
      if (pMems <= 1) {
        soloOrSplitSessions += 1
        return
      }

      let payerCount = 0
      let hasProxy = false
      if (p.memberPayments && typeof p.memberPayments === 'object') {
        const payers = Object.values(p.memberPayments)
        payerCount = payers.filter(x => x && (x.amount > 0 || x.verified || x.transRef)).length
        hasProxy = payers.some(x => x && (x.forAll || x.paidByProxy))
      }

      if (hasProxy || (payerCount === 1 && pMems > 1)) {
        hostOrSinglePayerSessions += 1
      } else {
        soloOrSplitSessions += 1
      }
    })

    const totalPaySessions = soloOrSplitSessions + hostOrSinglePayerSessions || 1
    const splitPayPct = Math.round((soloOrSplitSessions / totalPaySessions) * 100)
    const hostPayPct = 100 - splitPayPct

    // Dimension 8: F&B Dining & Spend Attachment per Player
    const diningPlayersCount = periodPlayersList.filter(p => p.hasOrderedFood || p.foodSpend > 0).length
    const playerFbAttachmentRate = uniquePlayersCount > 0 ? Math.round((diningPlayersCount / uniquePlayersCount) * 100) : 0
    const totalFoodRevInPeriod = periodPlayersList.reduce((s, p) => s + p.foodSpend, 0)
    const avgFbPerDiner = diningPlayersCount > 0 ? Math.round(totalFoodRevInPeriod / diningPlayersCount) : 0

    // Dimension 9: Favorite Story Genres (สไตล์แนวเกมที่ลูกค้าชอบ)
    const genreMap = {}
    filteredPayments.forEach(p => {
      const mg = allGames.find(g => (g.title && g.title.trim().toLowerCase() === (p.scriptTitle || '').trim().toLowerCase()) || g.id === p.scriptId)
      const tags = (mg && Array.isArray(mg.tags) && mg.tags.length > 0) ? mg.tags : ['สืบสวนทั่วไป']
      const pCount = p.members?.length || 1

      tags.forEach(tag => {
        const t = tag.trim()
        if (!genreMap[t]) genreMap[t] = { name: t, players: 0, sessions: 0, revenue: 0 }
        genreMap[t].players += pCount
        genreMap[t].sessions += 1
        genreMap[t].revenue += p.grandTotal || 0
      })
    })

    const topGenres = Object.values(genreMap).sort((a, b) => b.players - a.players).slice(0, 6)

    // Dimension 10: Top 10 High-Value Customers Leaderboard
    const topCustomers = periodPlayersList
      .sort((a, b) => b.totalSpend - a.totalSpend)
      .slice(0, 10)
      .map((c, idx) => {
        const lInfo = lifetimeMap.get(c.uid)
        return {
          rank: idx + 1,
          uid: c.uid,
          name: c.name,
          avatar: c.avatar,
          tier: c.tier,
          periodSessions: c.sessionsCount,
          lifetimeSessions: c.lifetimeSessions,
          periodSpend: c.totalSpend,
          lifetimeSpend: c.lifetimeSpend,
          gameSpend: c.gameSpend,
          foodSpend: c.foodSpend,
          fbAttachment: c.totalSpend > 0 ? Math.round((c.foodSpend / c.totalSpend) * 100) : 0,
          isNew: c.isNew,
          lastSeen: c.lastVisitDate ? c.lastVisitDate.toLocaleDateString('th-TH', { day: 'numeric', month: 'short', year: '2-digit' }) : '-',
          favoriteScript: c.scripts[0] || (lInfo && Array.from(lInfo.playedScripts)[0]) || 'สืบสวน',
        }
      })

    // Average days between visits for repeat players
    let totalGapDays = 0
    let gapCount = 0
    lifetimeMap.forEach(p => {
      if (p.visits.length >= 2) {
        const sortedV = [...p.visits].sort((a, b) => a.getTime() - b.getTime())
        for (let i = 1; i < sortedV.length; i++) {
          const diffDays = Math.round((sortedV[i].getTime() - sortedV[i - 1].getTime()) / 86400000)
          if (diffDays > 0 && diffDays < 180) {
            totalGapDays += diffDays
            gapCount += 1
          }
        }
      }
    })
    const avgDaysBetweenVisits = gapCount > 0 ? (totalGapDays / gapCount).toFixed(1) : '14.0'

    return {
      uniquePlayersCount,
      newCount,
      returningCount,
      repeatRate,
      newVsReturningData,
      rfmTable,
      frequencyCohorts,
      dayBehavior,
      weekdayPct,
      weekendPct,
      timeSlots,
      partySizeGroups,
      splitPayPct,
      hostPayPct,
      playerFbAttachmentRate,
      diningPlayersCount,
      avgFbPerDiner,
      topGenres,
      topCustomers,
      avgDaysBetweenVisits,
    }
  }, [payments, filteredPayments, members, allGames, startDate, now])

  // ── Ledger Search & Filter ────────────────────────────────────────────────
  const filteredLedgerPayments = useMemo(() => {
    return filteredPayments.filter(p => {
      if (ledgerFilter === 'with_deposit' && (!p.advanceDeposit || p.advanceDeposit <= 0)) return false
      if (ledgerFilter === 'with_food' && (!p.foodTotal || p.foodTotal <= 0)) return false
      if (ledgerFilter === 'game_only' && (p.foodTotal && p.foodTotal > 0)) return false
      if (!ledgerSearch.trim()) return true
      const q = ledgerSearch.toLowerCase()
      const title = (p.scriptTitle || '').toLowerCase()
      const dm = (p.dm || '').toLowerCase()
      const room = (p.room || '').toLowerCase()
      const id = (p.id || '').toLowerCase()
      return title.includes(q) || dm.includes(q) || room.includes(q) || id.includes(q)
    })
  }, [filteredPayments, ledgerFilter, ledgerSearch])

  if (loading) {
    return (
      <div className="adm-loading" style={{ minHeight: 360, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 12 }}>
        <div className="spinner" />
        <span style={{ fontSize: 13, color: '#64748B', fontWeight: 700 }}>กำลังโหลดข้อมูล Power BI Analytics...</span>
      </div>
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, fontFamily: "'Sarabun', sans-serif" }}>

      {/* ── POWER BI EXECUTIVE RIBBON / HEADER ── */}
      <div
        style={{
          background: 'linear-gradient(135deg, #0F172A 0%, #1E293B 100%)',
          borderRadius: 16,
          padding: '16px 22px',
          color: '#FFFFFF',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 14,
          boxShadow: '0 4px 20px rgba(15, 23, 42, 0.15)',
          border: '1px solid #334155',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
          <div
            style={{
              width: 46,
              height: 46,
              borderRadius: 12,
              background: 'linear-gradient(135deg, #0078D4 0%, #0284C7 100%)',
              color: '#FFFFFF',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: 22,
              boxShadow: '0 4px 12px rgba(0, 120, 212, 0.35)',
              flexShrink: 0,
            }}
          >
            <i className="fas fa-chart-column" />
          </div>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <h2 style={{ margin: 0, fontSize: 18, fontWeight: 900, letterSpacing: '-0.02em', color: '#FFFFFF' }}>
                SOFUN EXECUTIVE BUSINESS ANALYTICS
              </h2>
              <span
                style={{
                  fontSize: 10,
                  fontWeight: 800,
                  letterSpacing: '0.08em',
                  padding: '2px 8px',
                  borderRadius: 20,
                  background: 'rgba(56, 189, 248, 0.18)',
                  color: '#38BDF8',
                  border: '1px solid rgba(56, 189, 248, 0.3)',
                  textTransform: 'uppercase',
                }}
              >
                POWER BI ENGINE
              </span>
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  fontSize: 10,
                  fontWeight: 700,
                  color: '#4ADE80',
                  background: 'rgba(74, 222, 128, 0.15)',
                  padding: '2px 8px',
                  borderRadius: 20,
                  border: '1px solid rgba(74, 222, 128, 0.3)',
                }}
              >
                <span style={{ width: 6, height: 6, borderRadius: '50%', background: '#4ADE80' }} />
                LIVE SYNC
              </span>
            </div>
            <div style={{ fontSize: 11.5, color: '#94A3B8', marginTop: 3 }}>
              ระบบเก็บตัวเลข วิเคราะห์รายได้ กำลังการผลิต และพฤติกรรมลูกค้าเชิงธุรกิจ
            </div>
          </div>
        </div>

        {/* Header Action Buttons */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <button
            type="button"
            onClick={() => { setReportType('accounting'); setReportOpen(true) }}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 8,
              padding: '9px 16px',
              borderRadius: 10,
              background: 'linear-gradient(135deg, #0078D4 0%, #0284C7 100%)',
              color: '#FFFFFF',
              border: 'none',
              fontSize: 12.5,
              fontWeight: 800,
              cursor: 'pointer',
              boxShadow: '0 2px 10px rgba(0, 120, 212, 0.3)',
              transition: 'all 0.15s ease',
            }}
            onMouseEnter={e => e.currentTarget.style.transform = 'translateY(-1px)'}
            onMouseLeave={e => e.currentTarget.style.transform = 'none'}
          >
            <i className="fas fa-file-excel" />
            <span>Export Report CSV</span>
          </button>
        </div>
      </div>

      {/* ── POWER BI SLICERS BAR ── */}
      <div
        style={{
          background: '#FFFFFF',
          borderRadius: 14,
          padding: '12px 16px',
          border: '1px solid #E2E8F0',
          boxShadow: '0 2px 8px rgba(0,0,0,0.03)',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
        }}
      >
        {/* Row 1: Time Range Slicer */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 11.5, fontWeight: 800, color: '#64748B', textTransform: 'uppercase', letterSpacing: '0.05em', marginRight: 4 }}>
              <i className="fas fa-filter" style={{ marginRight: 4, color: '#0078D4' }} />
              ช่วงเวลา (Time Slicer):
            </span>
            {[
              { id: 'today', label: 'วันนี้' },
              { id: '7d', label: '7 วัน' },
              { id: '14d', label: '14 วัน' },
              { id: '30d', label: '30 วัน' },
              { id: 'mtd', label: 'เดือนนี้ (MTD)' },
              { id: '90d', label: 'ไตรมาส (90D)' },
              { id: 'all', label: 'ทั้งหมด' },
              { id: 'custom', label: 'กำหนดเอง (Custom)' },
            ].map(r => {
              const active = timeRange === r.id
              return (
                <button
                  key={r.id}
                  type="button"
                  onClick={() => setTimeRange(r.id)}
                  style={{
                    padding: '5px 12px',
                    borderRadius: 8,
                    fontSize: 12,
                    fontWeight: active ? 800 : 600,
                    border: active ? '1.5px solid #0078D4' : '1px solid #E2E8F0',
                    background: active ? '#0078D4' : '#F8FAFC',
                    color: active ? '#FFFFFF' : '#475569',
                    cursor: 'pointer',
                    boxShadow: active ? '0 2px 6px rgba(0, 120, 212, 0.25)' : 'none',
                    transition: 'all 0.15s ease',
                  }}
                >
                  {r.label}
                </button>
              )
            })}

            {/* Custom Date Range Picker */}
            {timeRange === 'custom' && (
              <div
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  background: '#EFF6FF',
                  padding: '3px 8px',
                  borderRadius: 8,
                  border: '1px solid #BFDBFE',
                }}
              >
                <span style={{ fontSize: 11, fontWeight: 700, color: '#1E40AF' }}>จาก:</span>
                <input
                  type="date"
                  value={customStartDate}
                  onChange={e => setCustomStartDate(e.target.value)}
                  style={{
                    padding: '3px 6px',
                    borderRadius: 6,
                    border: '1px solid #93C5FD',
                    fontSize: 11.5,
                    fontWeight: 700,
                    color: '#0F172A',
                    background: '#FFFFFF',
                    outline: 'none',
                  }}
                />
                <span style={{ fontSize: 11, fontWeight: 700, color: '#1E40AF' }}>ถึง:</span>
                <input
                  type="date"
                  value={customEndDate}
                  onChange={e => setCustomEndDate(e.target.value)}
                  style={{
                    padding: '3px 6px',
                    borderRadius: 6,
                    border: '1px solid #93C5FD',
                    fontSize: 11.5,
                    fontWeight: 700,
                    color: '#0F172A',
                    background: '#FFFFFF',
                    outline: 'none',
                  }}
                />
                {(customStartDate || customEndDate) && (
                  <button
                    type="button"
                    onClick={() => { setCustomStartDate(''); setCustomEndDate('') }}
                    style={{
                      background: 'none',
                      border: 'none',
                      color: '#EF4444',
                      cursor: 'pointer',
                      fontSize: 11,
                      padding: '2px 4px',
                    }}
                    title="ล้างช่วงวันที่"
                  >
                    <i className="fas fa-times" />
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Room Filter Slicer */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 11.5, fontWeight: 800, color: '#64748B' }}>
              ห้องเล่น:
            </span>
            <select
              value={selectedRoom}
              onChange={e => setSelectedRoom(e.target.value)}
              style={{
                padding: '5px 10px',
                borderRadius: 8,
                border: '1px solid #CBD5E1',
                background: '#FFFFFF',
                fontSize: 12,
                fontWeight: 700,
                color: '#0F172A',
                cursor: 'pointer',
                outline: 'none',
              }}
            >
              <option value="ALL">ทุกห้องจัดแสดง (All Rooms)</option>
              {availableRooms.map(r => (
                <option key={r} value={r}>{r}</option>
              ))}
            </select>
          </div>
        </div>

        {/* Row 2: Page Navigation / View Mode Slicer */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            borderTop: '1px solid #F1F5F9',
            paddingTop: 10,
            overflowX: 'auto',
          }}
        >
          <span style={{ fontSize: 11.5, fontWeight: 800, color: '#64748B', textTransform: 'uppercase', letterSpacing: '0.05em', marginRight: 4, flexShrink: 0 }}>
            มุมมองการวิเคราะห์:
          </span>
          {[
            { id: 'overview', label: 'ภาพรวมบริหาร', icon: 'fa-chart-pie' },
            { id: 'revenue', label: 'วิเคราะห์รายได้ & เงินมัดจำ', icon: 'fa-money-bill-trend-up' },
            { id: 'customers', label: 'วิเคราะห์พฤติกรรมลูกค้า', icon: 'fa-users-gear' },
            { id: 'scripts', label: 'ประสิทธิภาพสคริปต์', icon: 'fa-book-skull' },
            { id: 'fb', label: 'อาหาร & เครื่องดื่ม (F&B)', icon: 'fa-utensils' },
            { id: 'ops', label: 'DM & การใช้ห้อง', icon: 'fa-user-tie' },
            { id: 'bookings', label: 'การจอง & กรวยแปลงสภาพ', icon: 'fa-users-rectangle' },
          ].map(tab => {
            const active = activeView === tab.id
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveView(tab.id)}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 7,
                  padding: '6px 14px',
                  borderRadius: 8,
                  fontSize: 12,
                  fontWeight: active ? 800 : 700,
                  background: active ? '#0F172A' : '#F1F5F9',
                  color: active ? '#FFFFFF' : '#475569',
                  border: active ? '1px solid #0F172A' : '1px solid #E2E8F0',
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                  boxShadow: active ? '0 2px 6px rgba(15, 23, 42, 0.2)' : 'none',
                  transition: 'all 0.15s ease',
                  flexShrink: 0,
                }}
              >
                <i className={`fas ${tab.icon}`} style={{ fontSize: 11, color: active ? '#38BDF8' : '#64748B' }} />
                <span>{tab.label}</span>
              </button>
            )
          })}
        </div>
      </div>

      {/* ── POWER BI EXECUTIVE KPI CARDS GRID (6 TILES) ── */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
          gap: 12,
        }}
      >
        {/* KPI 1: Grand Real Revenue (True Business Economics) */}
        <div
          style={{
            background: '#FFFFFF',
            border: '1px solid #E2E8F0',
            borderTop: '3.5px solid #0078D4',
            borderRadius: 12,
            padding: '14px 16px',
            boxShadow: '0 2px 6px rgba(0,0,0,0.02)',
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span style={{ fontSize: 11, fontWeight: 800, color: '#64748B', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
              รายได้รวมสุทธิทั้งปาร์ตี้ (Grand Real Total)
            </span>
            <div style={{ width: 28, height: 28, borderRadius: 8, background: '#EFF6FF', color: '#0078D4', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 13 }}>
              <i className="fas fa-coins" />
            </div>
          </div>
          <div>
            <div style={{ fontSize: 24, fontWeight: 900, color: '#0F172A', fontFamily: "'Barlow Condensed', sans-serif", letterSpacing: '-0.02em', lineHeight: 1.1 }}>
              ฿{totalRealRevenue.toLocaleString()}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 4 }}>
              {revenueGrowth !== null ? (
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 3,
                    fontSize: 10.5,
                    fontWeight: 800,
                    padding: '1px 6px',
                    borderRadius: 4,
                    background: revenueGrowth >= 0 ? '#DCFCE7' : '#FEE2E2',
                    color: revenueGrowth >= 0 ? '#166534' : '#991B1B',
                  }}
                >
                  <i className={`fas ${revenueGrowth >= 0 ? 'fa-arrow-trend-up' : 'fa-arrow-trend-down'}`} />
                  {revenueGrowth >= 0 ? `+${revenueGrowth}%` : `${revenueGrowth}%`}
                </span>
              ) : (
                <span style={{ fontSize: 10.5, color: '#64748B' }}>ฐานข้อมูลสะสม</span>
              )}
              <span style={{ fontSize: 10.5, color: '#94A3B8' }}>vs ช่วงก่อนหน้า</span>
            </div>
          </div>
          {/* Mini 3-Way Split Progress Bar */}
          <div>
            <div style={{ width: '100%', height: 6, borderRadius: 3, background: '#E2E8F0', overflow: 'hidden', display: 'flex' }}>
              <div style={{ width: `${depositSharePct}%`, background: '#8B5CF6', height: '100%' }} title={`มัดจำ: ${depositSharePct}%`} />
              <div style={{ width: `${Math.round((totalGameCashier / (totalRealRevenue || 1)) * 100)}%`, background: '#0078D4', height: '100%' }} title={`เกมแคชเชียร์`} />
              <div style={{ width: `${foodSharePct}%`, background: '#10B981', height: '100%' }} title={`อาหาร: ${foodSharePct}%`} />
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10, color: '#64748B', marginTop: 3 }}>
              <span>มัดจำ ฿{totalAdvanceDeposit.toLocaleString()}</span>
              <span>แคชเชียร์ ฿{totalCashierRevenue.toLocaleString()}</span>
            </div>
          </div>
        </div>

        {/* KPI 2: Advance Deposit Revenue */}
        <div
          style={{
            background: '#FFFFFF',
            border: '1px solid #E2E8F0',
            borderTop: '3.5px solid #8B5CF6',
            borderRadius: 12,
            padding: '14px 16px',
            boxShadow: '0 2px 6px rgba(0,0,0,0.02)',
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span style={{ fontSize: 11, fontWeight: 800, color: '#64748B', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
              เงินมัดจำล่วงหน้า (Advance Deposit)
            </span>
            <div style={{ width: 28, height: 28, borderRadius: 8, background: '#EDE9FE', color: '#8B5CF6', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 13 }}>
              <i className="fas fa-hand-holding-dollar" />
            </div>
          </div>
          <div>
            <div style={{ fontSize: 24, fontWeight: 900, color: '#8B5CF6', fontFamily: "'Barlow Condensed', sans-serif", letterSpacing: '-0.02em', lineHeight: 1.1 }}>
              ฿{totalAdvanceDeposit.toLocaleString()}
            </div>
            <div style={{ fontSize: 11, color: '#6D28D9', fontWeight: 700, marginTop: 4 }}>
              สัดส่วน {depositSharePct}% ของรายได้รวมจริง
            </div>
          </div>
          <div style={{ fontSize: 10.5, color: '#64748B', borderTop: '1px solid #F1F5F9', paddingTop: 4 }}>
            มัดจำตามเรทแต่ละเกม (฿0 - ฿495/คน)
          </div>
        </div>

        {/* KPI 3: Cashier Collected Revenue */}
        <div
          style={{
            background: '#FFFFFF',
            border: '1px solid #E2E8F0',
            borderTop: '3.5px solid #0D9488',
            borderRadius: 12,
            padding: '14px 16px',
            boxShadow: '0 2px 6px rgba(0,0,0,0.02)',
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span style={{ fontSize: 11, fontWeight: 800, color: '#64748B', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
              ยอดเก็บหน้าแคชเชียร์ (Cashier Collected)
            </span>
            <div style={{ width: 28, height: 28, borderRadius: 8, background: '#CCFBF1', color: '#0D9488', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 13 }}>
              <i className="fas fa-cash-register" />
            </div>
          </div>
          <div>
            <div style={{ fontSize: 24, fontWeight: 900, color: '#0F172A', fontFamily: "'Barlow Condensed', sans-serif", letterSpacing: '-0.02em', lineHeight: 1.1 }}>
              ฿{totalCashierRevenue.toLocaleString()}
            </div>
            <div style={{ fontSize: 11, color: '#059669', fontWeight: 700, marginTop: 4 }}>
              ค่าเกม ฿{totalGameCashier.toLocaleString()} · F&B ฿{foodRevenue.toLocaleString()}
            </div>
          </div>
          <div style={{ fontSize: 10.5, color: '#64748B', borderTop: '1px solid #F1F5F9', paddingTop: 4 }}>
            สัดส่วน {cashierSharePct}% ของรายได้รวมจริง
          </div>
        </div>

        {/* KPI 4: True Game Revenue */}
        <div
          style={{
            background: '#FFFFFF',
            border: '1px solid #E2E8F0',
            borderTop: '3.5px solid #0284C7',
            borderRadius: 12,
            padding: '14px 16px',
            boxShadow: '0 2px 6px rgba(0,0,0,0.02)',
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span style={{ fontSize: 11, fontWeight: 800, color: '#64748B', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
              ยอดค่าเกมสุทธิ (True Game Revenue)
            </span>
            <div style={{ width: 28, height: 28, borderRadius: 8, background: '#E0F2FE', color: '#0284C7', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 13 }}>
              <i className="fas fa-gamepad" />
            </div>
          </div>
          <div>
            <div style={{ fontSize: 24, fontWeight: 900, color: '#0284C7', fontFamily: "'Barlow Condensed', sans-serif", letterSpacing: '-0.02em', lineHeight: 1.1 }}>
              ฿{totalTrueGameRevenue.toLocaleString()}
            </div>
            <div style={{ fontSize: 11, color: '#0284C7', fontWeight: 700, marginTop: 4 }}>
              รวมมัดจำ + เกมแคชเชียร์ ({gameSharePct}%)
            </div>
          </div>
          <div style={{ fontSize: 10.5, color: '#64748B', borderTop: '1px solid #F1F5F9', paddingTop: 4 }}>
            เฉลี่ย ฿{totalPlayers > 0 ? Math.round(totalTrueGameRevenue / totalPlayers) : 0} / ผู้เล่น
          </div>
        </div>

        {/* KPI 5: F&B Revenue */}
        <div
          style={{
            background: '#FFFFFF',
            border: '1px solid #E2E8F0',
            borderTop: '3.5px solid #10B981',
            borderRadius: 12,
            padding: '14px 16px',
            boxShadow: '0 2px 6px rgba(0,0,0,0.02)',
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span style={{ fontSize: 11, fontWeight: 800, color: '#64748B', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
              อาหาร & เครื่องดื่ม (F&B Revenue)
            </span>
            <div style={{ width: 28, height: 28, borderRadius: 8, background: '#DCFCE7', color: '#16A34A', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 13 }}>
              <i className="fas fa-utensils" />
            </div>
          </div>
          <div>
            <div style={{ fontSize: 24, fontWeight: 900, color: '#10B981', fontFamily: "'Barlow Condensed', sans-serif", letterSpacing: '-0.02em', lineHeight: 1.1 }}>
              ฿{foodRevenue.toLocaleString()}
            </div>
            <div style={{ fontSize: 11, color: '#16A34A', fontWeight: 700, marginTop: 4 }}>
              Attachment Rate {fbAttachmentRate}% ของปาร์ตี้
            </div>
          </div>
          <div style={{ fontSize: 10.5, color: '#64748B', borderTop: '1px solid #F1F5F9', paddingTop: 4 }}>
            สั่งอาหาร {fbSessionsCount} จาก {totalSessions} รอบ
          </div>
        </div>

        {/* KPI 6: Total Discounts Given */}
        <div
          style={{
            background: '#FFFFFF',
            border: '1px solid #E2E8F0',
            borderTop: '3.5px solid #F43F5E',
            borderRadius: 12,
            padding: '14px 16px',
            boxShadow: '0 2px 6px rgba(0,0,0,0.02)',
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span style={{ fontSize: 11, fontWeight: 800, color: '#64748B', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
              ส่วนลดที่มอบให้ (Discounts)
            </span>
            <div style={{ width: 28, height: 28, borderRadius: 8, background: '#FFE4E6', color: '#E11D48', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 13 }}>
              <i className="fas fa-tags" />
            </div>
          </div>
          <div>
            <div style={{ fontSize: 24, fontWeight: 900, color: '#E11D48', fontFamily: "'Barlow Condensed', sans-serif", letterSpacing: '-0.02em', lineHeight: 1.1 }}>
              ฿{totalDiscounts.toLocaleString()}
            </div>
            <div style={{ fontSize: 11, color: '#BE123C', fontWeight: 700, marginTop: 4 }}>
              โปรโมชัน & ส่วนลดรายบุคคล
            </div>
          </div>
          <div style={{ fontSize: 10.5, color: '#64748B', borderTop: '1px solid #F1F5F9', paddingTop: 4 }}>
            บันทึกจริงในประวัติแคชเชียร์
          </div>
        </div>
      </div>

      {/* ── VIEW 1: EXECUTIVE SUMMARY (ภาพรวมบริหาร) ── */}
      {activeView === 'overview' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {/* Main Visuals 2x2 Matrix: 1. Game Fees | 2. Food Fees | 3. Players & Sessions | 4. Sales Mix */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))', gap: 14 }}>

            {/* Visual 1: Game Revenue Trend (แยกกราฟ ค่าเกม) */}
            <div
              style={{
                background: '#FFFFFF',
                borderRadius: 14,
                padding: '16px 20px',
                border: '1px solid #E2E8F0',
                borderTop: '3.5px solid #0078D4',
                boxShadow: '0 2px 8px rgba(0,0,0,0.03)',
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'space-between',
              }}
            >
              <div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <div style={{ width: 28, height: 28, borderRadius: 8, background: '#EFF6FF', color: '#0078D4', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 13 }}>
                      <i className="fas fa-gamepad" />
                    </div>
                    <div>
                      <div style={{ fontSize: 13.5, fontWeight: 800, color: '#0F172A' }}>
                        ยอดค่าเกมรายวัน (Game Fees)
                      </div>
                      <div style={{ fontSize: 10.5, color: '#64748B' }}>
                        เฉลี่ย ฿{gameStats.avg.toLocaleString()} / วัน {gameStats.peakVal > 0 ? `· พีค ฿${gameStats.peakVal.toLocaleString()} (${gameStats.peakDate})` : ''}
                      </div>
                    </div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <div style={{ fontSize: 16, fontWeight: 900, color: '#0078D4', fontFamily: "'Barlow Condensed', sans-serif" }}>
                      ฿{gameRevenue.toLocaleString()}
                    </div>
                    <span style={{ fontSize: 10.5, fontWeight: 700, color: '#0078D4', background: '#EFF6FF', padding: '1px 6px', borderRadius: 4 }}>
                      {gameSharePct}% ของรายได้
                    </span>
                  </div>
                </div>

                <ResponsiveContainer width="100%" height={210}>
                  <BarChart data={dailyTrendData} margin={{ top: 10, right: 10, left: 0, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#F1F5F9" vertical={false} />
                    <XAxis dataKey="date" tick={{ fontSize: 10.5, fill: '#64748B' }} />
                    <YAxis tickFormatter={fmtMoney} tick={{ fontSize: 10.5, fill: '#64748B' }} width={42} />
                    <Tooltip
                      contentStyle={{ borderRadius: 10, border: '1px solid #E2E8F0', boxShadow: '0 4px 14px rgba(0,0,0,0.08)', fontSize: 12 }}
                      formatter={val => [`฿${Number(val).toLocaleString()}`, 'ยอดค่าเกม']}
                    />
                    <Bar dataKey="ค่าเกม" name="ยอดค่าเกม" fill="#0078D4" radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>

              <div style={{ borderTop: '1px solid #F1F5F9', paddingTop: 8, marginTop: 8, display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 11, color: '#64748B' }}>
                <span>รอบเล่นรวม {totalSessions} รอบ</span>
                <span>เฉลี่ย ฿{totalPlayers > 0 ? Math.round(gameRevenue / totalPlayers) : 0} / ผู้เล่น</span>
              </div>
            </div>

            {/* Visual 2: Food & Beverage Revenue Trend (แยกกราฟ ค่าอาหาร) */}
            <div
              style={{
                background: '#FFFFFF',
                borderRadius: 14,
                padding: '16px 20px',
                border: '1px solid #E2E8F0',
                borderTop: '3.5px solid #10B981',
                boxShadow: '0 2px 8px rgba(0,0,0,0.03)',
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'space-between',
              }}
            >
              <div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <div style={{ width: 28, height: 28, borderRadius: 8, background: '#ECFDF5', color: '#10B981', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 13 }}>
                      <i className="fas fa-utensils" />
                    </div>
                    <div>
                      <div style={{ fontSize: 13.5, fontWeight: 800, color: '#0F172A' }}>
                        ยอดค่าอาหาร & เครื่องดื่มรายวัน (F&B Fees)
                      </div>
                      <div style={{ fontSize: 10.5, color: '#64748B' }}>
                        เฉลี่ย ฿{foodStats.avg.toLocaleString()} / วัน {foodStats.peakVal > 0 ? `· พีค ฿${foodStats.peakVal.toLocaleString()} (${foodStats.peakDate})` : ''}
                      </div>
                    </div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <div style={{ fontSize: 16, fontWeight: 900, color: '#10B981', fontFamily: "'Barlow Condensed', sans-serif" }}>
                      ฿{foodRevenue.toLocaleString()}
                    </div>
                    <span style={{ fontSize: 10.5, fontWeight: 700, color: '#047857', background: '#ECFDF5', padding: '1px 6px', borderRadius: 4 }}>
                      {foodSharePct}% ของรายได้
                    </span>
                  </div>
                </div>

                <ResponsiveContainer width="100%" height={210}>
                  <BarChart data={dailyTrendData} margin={{ top: 10, right: 10, left: 0, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#F1F5F9" vertical={false} />
                    <XAxis dataKey="date" tick={{ fontSize: 10.5, fill: '#64748B' }} />
                    <YAxis tickFormatter={fmtMoney} tick={{ fontSize: 10.5, fill: '#64748B' }} width={42} />
                    <Tooltip
                      contentStyle={{ borderRadius: 10, border: '1px solid #E2E8F0', boxShadow: '0 4px 14px rgba(0,0,0,0.08)', fontSize: 12 }}
                      formatter={val => [`฿${Number(val).toLocaleString()}`, 'ยอดค่าอาหาร & เครื่องดื่ม']}
                    />
                    <Bar dataKey="ค่าอาหาร" name="ยอดค่าอาหาร" fill="#10B981" radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>

              <div style={{ borderTop: '1px solid #F1F5F9', paddingTop: 8, marginTop: 8, display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 11, color: '#64748B' }}>
                <span>อัตราการสั่ง F&B: {fbAttachmentRate}% ของปาร์ตี้</span>
                <span>เฉลี่ย ฿{avgFbPerSession} / รอบเล่น</span>
              </div>
            </div>

            {/* Visual 3: Player Volume & Sessions Trend (แยกกราฟ จำนวนผู้เล่น) */}
            <div
              style={{
                background: '#FFFFFF',
                borderRadius: 14,
                padding: '16px 20px',
                border: '1px solid #E2E8F0',
                borderTop: '3.5px solid #D97706',
                boxShadow: '0 2px 8px rgba(0,0,0,0.03)',
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'space-between',
              }}
            >
              <div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <div style={{ width: 28, height: 28, borderRadius: 8, background: '#FEF3C7', color: '#D97706', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 13 }}>
                      <i className="fas fa-users" />
                    </div>
                    <div>
                      <div style={{ fontSize: 13.5, fontWeight: 800, color: '#0F172A' }}>
                        จำนวนผู้เล่น & รอบจัดแสดง (Player Volume)
                      </div>
                      <div style={{ fontSize: 10.5, color: '#64748B' }}>
                        เฉลี่ย {playerStats.avg} คน / วัน {playerStats.peakVal > 0 ? `· พีค ${playerStats.peakVal} คน (${playerStats.peakDate})` : ''}
                      </div>
                    </div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <div style={{ fontSize: 16, fontWeight: 900, color: '#D97706', fontFamily: "'Barlow Condensed', sans-serif" }}>
                      {totalPlayers} <span style={{ fontSize: 12, fontWeight: 600 }}>คน</span>
                    </div>
                    <span style={{ fontSize: 10.5, fontWeight: 700, color: '#6D28D9', background: '#EDE9FE', padding: '1px 6px', borderRadius: 4 }}>
                      {totalSessions} รอบจัดแสดง
                    </span>
                  </div>
                </div>

                <ResponsiveContainer width="100%" height={210}>
                  <ComposedChart data={dailyTrendData} margin={{ top: 10, right: 10, left: 0, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#F1F5F9" vertical={false} />
                    <XAxis dataKey="date" tick={{ fontSize: 10.5, fill: '#64748B' }} />
                    <YAxis yAxisId="left" tick={{ fontSize: 10.5, fill: '#64748B' }} width={28} />
                    <YAxis yAxisId="right" orientation="right" tick={{ fontSize: 10.5, fill: '#8B5CF6' }} width={24} />
                    <Tooltip
                      contentStyle={{ borderRadius: 10, border: '1px solid #E2E8F0', boxShadow: '0 4px 14px rgba(0,0,0,0.08)', fontSize: 12 }}
                      formatter={(val, name) => [name === 'ผู้เล่น' ? `${val} คน` : `${val} รอบ`, name]}
                    />
                    <Legend wrapperStyle={{ fontSize: 11, paddingTop: 4 }} />
                    <Bar yAxisId="left" dataKey="ผู้เล่น" name="ผู้เล่น" fill="#D97706" radius={[4, 4, 0, 0]} />
                    <Line yAxisId="right" type="monotone" dataKey="รอบเล่น" name="รอบเล่น" stroke="#8B5CF6" strokeWidth={2.5} dot={{ r: 3, fill: '#8B5CF6' }} />
                  </ComposedChart>
                </ResponsiveContainer>
              </div>

              <div style={{ borderTop: '1px solid #F1F5F9', paddingTop: 8, marginTop: 8, display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 11, color: '#64748B' }}>
                <span>แท่งสีส้ม: ผู้เล่น (คน)</span>
                <span>เส้นสีม่วง: จำนวนรอบจัดแสดง (รอบ)</span>
              </div>
            </div>

            {/* Visual 4: Revenue Category Share Donut (สัดส่วนรายได้ภาพรวม) */}
            <div
              style={{
                background: '#FFFFFF',
                borderRadius: 14,
                padding: '16px 20px',
                border: '1px solid #E2E8F0',
                borderTop: '3.5px solid #6366F1',
                boxShadow: '0 2px 8px rgba(0,0,0,0.03)',
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'space-between',
              }}
            >
              <div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <div style={{ width: 28, height: 28, borderRadius: 8, background: '#EEF2FF', color: '#6366F1', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 13 }}>
                      <i className="fas fa-chart-pie" />
                    </div>
                    <div>
                      <div style={{ fontSize: 13.5, fontWeight: 800, color: '#0F172A' }}>
                        สัดส่วนรายได้ภาพรวม (Sales Mix)
                      </div>
                      <div style={{ fontSize: 10.5, color: '#64748B' }}>
                        การกระจายตัวของค่าเกมเทียบกับ F&B
                      </div>
                    </div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <div style={{ fontSize: 16, fontWeight: 900, color: '#0F172A', fontFamily: "'Barlow Condensed', sans-serif" }}>
                      ฿{totalRevenue.toLocaleString()}
                    </div>
                    <span style={{ fontSize: 10.5, color: '#64748B' }}>
                      รายได้รวมสุทธิ
                    </span>
                  </div>
                </div>

                {totalRevenue > 0 ? (
                  <div style={{ position: 'relative', width: '100%', height: 180 }}>
                    <ResponsiveContainer width="100%" height={180}>
                      <PieChart>
                        <Pie
                          data={pieData}
                          cx="50%"
                          cy="50%"
                          innerRadius={50}
                          outerRadius={75}
                          dataKey="value"
                          paddingAngle={3}
                        >
                          {pieData.map((entry, index) => (
                            <Cell key={`cell-${index}`} fill={entry.color} />
                          ))}
                        </Pie>
                        <Tooltip formatter={v => `฿${Number(v).toLocaleString()}`} contentStyle={{ fontSize: 12, borderRadius: 8 }} />
                      </PieChart>
                    </ResponsiveContainer>
                    {/* Center Metric */}
                    <div
                      style={{
                        position: 'absolute',
                        top: '50%',
                        left: '50%',
                        transform: 'translate(-50%, -50%)',
                        textAlign: 'center',
                        pointerEvents: 'none',
                      }}
                    >
                      <div style={{ fontSize: 10, color: '#64748B', fontWeight: 700, textTransform: 'uppercase' }}>รวม</div>
                      <div style={{ fontSize: 15, fontWeight: 900, color: '#0F172A', fontFamily: "'Barlow Condensed', sans-serif" }}>
                        ฿{fmtMoney(totalRevenue)}
                      </div>
                    </div>
                  </div>
                ) : (
                  <div style={{ height: 180, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#94A3B8', fontSize: 12 }}>
                    ไม่มีข้อมูลธุรกรรม
                  </div>
                )}
              </div>

              {/* Legend Summary */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, borderTop: '1px solid #F1F5F9', paddingTop: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 11.5 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span style={{ width: 8, height: 8, borderRadius: '50%', background: '#0078D4' }} />
                    <span style={{ color: '#475569', fontWeight: 600 }}>ค่าเกม</span>
                  </div>
                  <strong style={{ color: '#0F172A' }}>฿{gameRevenue.toLocaleString()} ({gameSharePct}%)</strong>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 11.5 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span style={{ width: 8, height: 8, borderRadius: '50%', background: '#10B981' }} />
                    <span style={{ color: '#475569', fontWeight: 600 }}>อาหาร & เครื่องดื่ม</span>
                  </div>
                  <strong style={{ color: '#0F172A' }}>฿{foodRevenue.toLocaleString()} ({foodSharePct}%)</strong>
                </div>
              </div>
            </div>

          </div>

          {/* Quick Top 5 Scripts Performance Table */}
          <div
            style={{
              background: '#FFFFFF',
              borderRadius: 14,
              padding: '16px 20px',
              border: '1px solid #E2E8F0',
              boxShadow: '0 2px 8px rgba(0,0,0,0.03)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
              <div>
                <div style={{ fontSize: 13.5, fontWeight: 800, color: '#0F172A' }}>
                  <i className="fas fa-trophy" style={{ color: '#D97706', marginRight: 6 }} />
                  5 อันดับสคริปต์ทำเงินสูงสุด (Top Revenue Generating Scripts)
                </div>
                <div style={{ fontSize: 11, color: '#64748B', marginTop: 2 }}>
                  จัดอันดับตามรายได้รวมและจำนวนรอบการจัดแสดง
                </div>
              </div>
              <button
                type="button"
                onClick={() => setActiveView('scripts')}
                style={{
                  padding: '5px 12px',
                  borderRadius: 8,
                  background: '#F1F5F9',
                  color: '#0078D4',
                  border: '1px solid #CBD5E1',
                  fontSize: 11.5,
                  fontWeight: 700,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                }}
              >
                <span>ดูสคริปต์ทั้งหมด</span>
                <i className="fas fa-arrow-right" style={{ fontSize: 10 }} />
              </button>
            </div>

            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5, textAlign: 'left' }}>
                <thead>
                  <tr style={{ background: '#F8FAFC', color: '#64748B', borderBottom: '1.5px solid #E2E8F0', textTransform: 'uppercase', fontSize: 11, letterSpacing: '0.04em' }}>
                    <th style={{ padding: '8px 12px' }}>อันดับ</th>
                    <th style={{ padding: '8px 12px' }}>สคริปต์เกม</th>
                    <th style={{ padding: '8px 12px', textAlign: 'center' }}>จำนวนรอบ</th>
                    <th style={{ padding: '8px 12px', textAlign: 'center' }}>ผู้เล่น</th>
                    <th style={{ padding: '8px 12px', textAlign: 'right' }}>รายได้รวม</th>
                    <th style={{ padding: '8px 12px', textAlign: 'right' }}>ARPU (เฉลี่ย/คน)</th>
                    <th style={{ padding: '8px 12px', textAlign: 'center' }}>สัดส่วนรายได้</th>
                  </tr>
                </thead>
                <tbody>
                  {scriptMatrix.slice(0, 5).map((g, idx) => (
                    <tr key={g.name} style={{ borderBottom: '1px solid #F1F5F9', transition: 'background 0.15s' }}>
                      <td style={{ padding: '10px 12px' }}>
                        <span
                          style={{
                            width: 22,
                            height: 22,
                            borderRadius: '50%',
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            fontSize: 11,
                            fontWeight: 900,
                            background: idx === 0 ? '#FEF3C7' : idx === 1 ? '#F1F5F9' : idx === 2 ? '#FFEDD5' : '#F8FAFC',
                            color: idx === 0 ? '#B45309' : idx === 1 ? '#475569' : idx === 2 ? '#C2410C' : '#64748B',
                            border: '1px solid #E2E8F0',
                          }}
                        >
                          {idx + 1}
                        </span>
                      </td>
                      <td style={{ padding: '10px 12px', fontWeight: 800, color: '#0F172A' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                          {g.image ? (
                            <img src={convertImg(g.image, 60)} alt="" style={{ width: 28, height: 38, borderRadius: 5, objectFit: 'cover' }} />
                          ) : (
                            <div style={{ width: 28, height: 38, borderRadius: 5, background: '#E2E8F0', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#94A3B8', fontSize: 12 }}>
                              <i className="fas fa-masks-theater" />
                            </div>
                          )}
                          <div>
                            <div>{g.name}</div>
                            <div style={{ fontSize: 10.5, color: '#64748B', fontWeight: 500 }}>
                              {g.difficulty} · {g.playersStr}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td style={{ padding: '10px 12px', textAlign: 'center', fontWeight: 700, color: '#0F172A' }}>
                        {g.sessions} รอบ
                      </td>
                      <td style={{ padding: '10px 12px', textAlign: 'center', color: '#475569' }}>
                        {g.players} คน
                      </td>
                      <td style={{ padding: '10px 12px', textAlign: 'right', fontWeight: 900, color: '#0078D4' }}>
                        ฿{g.totalRevenue.toLocaleString()}
                      </td>
                      <td style={{ padding: '10px 12px', textAlign: 'right', fontWeight: 700, color: '#059669' }}>
                        ฿{g.arpu.toLocaleString()}
                      </td>
                      <td style={{ padding: '10px 12px', textAlign: 'center' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, justifyContent: 'center' }}>
                          <div style={{ width: 60, height: 6, borderRadius: 3, background: '#E2E8F0', overflow: 'hidden' }}>
                            <div style={{ width: `${g.revShare}%`, height: '100%', background: '#0078D4' }} />
                          </div>
                          <span style={{ fontSize: 11, fontWeight: 700, color: '#64748B' }}>{g.revShare}%</span>
                        </div>
                      </td>
                    </tr>
                  ))}
                  {scriptMatrix.length === 0 && (
                    <tr>
                      <td colSpan={7} style={{ textAlign: 'center', padding: '24px', color: '#94A3B8' }}>
                        ไม่มีข้อมูลสคริปต์ในช่วงเวลานี้
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Quick Customer Behavior Insights Bar in Overview */}
          <div
            style={{
              background: '#FFFFFF',
              borderRadius: 14,
              padding: '16px 20px',
              border: '1px solid #E2E8F0',
              borderLeft: '4.5px solid #8B5CF6',
              boxShadow: '0 2px 8px rgba(0,0,0,0.03)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 14,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <div style={{ width: 38, height: 38, borderRadius: 10, background: '#EDE9FE', color: '#8B5CF6', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 16 }}>
                <i className="fas fa-users-gear" />
              </div>
              <div>
                <div style={{ fontSize: 13.5, fontWeight: 800, color: '#0F172A', display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span>ไฮไลท์พฤติกรรมลูกค้า (Customer Behavior Highlights)</span>
                  <span style={{ fontSize: 10.5, fontWeight: 700, padding: '1px 6px', borderRadius: 4, background: '#F5F3FF', color: '#7C3AED' }}>
                    Repeat Rate: {customerAnalytics.repeatRate}%
                  </span>
                </div>
                <div style={{ fontSize: 11, color: '#64748B', marginTop: 2 }}>
                  ผู้เล่นแอคทีฟ {customerAnalytics.uniquePlayersCount} คน · อัตราเล่นซ้ำ {customerAnalytics.repeatRate}% · ลูกค้าประจำกลับมาเล่นทุกๆ {customerAnalytics.avgDaysBetweenVisits} วัน · สั่งอาหาร {customerAnalytics.playerFbAttachmentRate}%
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setActiveView('customers')}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                padding: '7px 14px',
                borderRadius: 8,
                fontSize: 12,
                fontWeight: 800,
                background: '#F5F3FF',
                color: '#7C3AED',
                border: '1px solid #DDD6FE',
                cursor: 'pointer',
                transition: 'all 0.15s ease',
              }}
            >
              <span>ดูการวิเคราะห์พฤติกรรมลูกค้าเชิงลึก (10 มิติ)</span>
              <i className="fas fa-arrow-right" style={{ fontSize: 11 }} />
            </button>
          </div>
        </div>
      )}

      {/* ── VIEW 2: SCRIPT & GAME INTELLIGENCE (ประสิทธิภาพสคริปต์) ── */}
      {/* ── VIEW 2: REVENUE & ADVANCE DEPOSIT INTELLIGENCE (วิเคราะห์รายได้ & เงินมัดจำ) ── */}
      {activeView === 'revenue' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>

          {/* Revenue Waterfall & Mathematical Balance Cards */}
          <div
            style={{
              background: '#FFFFFF',
              borderRadius: 14,
              padding: '20px 22px',
              border: '1px solid #E2E8F0',
              borderTop: '3.5px solid #8B5CF6',
              boxShadow: '0 2px 8px rgba(0,0,0,0.03)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10, marginBottom: 16 }}>
              <div>
                <div style={{ fontSize: 15, fontWeight: 900, color: '#0F172A' }}>
                  <i className="fas fa-diagram-project" style={{ color: '#8B5CF6', marginRight: 8 }} />
                  โครงสร้างรายได้จริงและการกระทบยอดเงินมัดจำ (Revenue Composition & Deposit Bridge)
                </div>
                <div style={{ fontSize: 11.5, color: '#64748B', marginTop: 2 }}>
                  สูตรสมการคำนวณที่ถูกต้อง 100%: รายได้จริงทั้งปาร์ตี้ = เงินมัดจำล่วงหน้า + ยอดชำระหน้าแคชเชียร์
                </div>
              </div>
              <span
                style={{
                  fontSize: 11,
                  fontWeight: 800,
                  padding: '4px 10px',
                  borderRadius: 20,
                  background: '#EDE9FE',
                  color: '#6D28D9',
                  border: '1px solid #DDD6FE',
                }}
              >
                <i className="fas fa-check-double" style={{ marginRight: 5 }} />
                AUDITED & RECONCILED
              </span>
            </div>

            {/* Waterfall Flow Cards */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
                gap: 12,
                alignItems: 'center',
              }}
            >
              {/* Box 1: Advance Deposit */}
              <div
                style={{
                  background: '#F5F3FF',
                  borderRadius: 12,
                  padding: '14px 16px',
                  border: '1.5px solid #DDD6FE',
                }}
              >
                <div style={{ fontSize: 11, fontWeight: 800, color: '#6D28D9', textTransform: 'uppercase' }}>
                  1. มัดจำล่วงหน้า
                </div>
                <div style={{ fontSize: 22, fontWeight: 900, color: '#6D28D9', fontFamily: "'Barlow Condensed', sans-serif", marginTop: 4 }}>
                  +฿{totalAdvanceDeposit.toLocaleString()}
                </div>
                <div style={{ fontSize: 10.5, color: '#7C3AED', marginTop: 2 }}>
                  จ่ายก่อนเล่นผ่านระบบจอง ({depositSharePct}%)
                </div>
              </div>

              {/* Box 2: Game Cashier */}
              <div
                style={{
                  background: '#EFF6FF',
                  borderRadius: 12,
                  padding: '14px 16px',
                  border: '1.5px solid #BFDBFE',
                }}
              >
                <div style={{ fontSize: 11, fontWeight: 800, color: '#1D4ED8', textTransform: 'uppercase' }}>
                  2. ค่าเกมหน้าแคชเชียร์
                </div>
                <div style={{ fontSize: 22, fontWeight: 900, color: '#1D4ED8', fontFamily: "'Barlow Condensed', sans-serif", marginTop: 4 }}>
                  +฿{totalGameCashier.toLocaleString()}
                </div>
                <div style={{ fontSize: 10.5, color: '#2563EB', marginTop: 2 }}>
                  ส่วนต่างค่าเกมหน้าร้าน
                </div>
              </div>

              {/* Box 3: Food & Beverage */}
              <div
                style={{
                  background: '#ECFDF5',
                  borderRadius: 12,
                  padding: '14px 16px',
                  border: '1.5px solid #A7F3D0',
                }}
              >
                <div style={{ fontSize: 11, fontWeight: 800, color: '#047857', textTransform: 'uppercase' }}>
                  3. อาหาร & เครื่องดื่ม
                </div>
                <div style={{ fontSize: 22, fontWeight: 900, color: '#047857', fontFamily: "'Barlow Condensed', sans-serif", marginTop: 4 }}>
                  +฿{foodRevenue.toLocaleString()}
                </div>
                <div style={{ fontSize: 10.5, color: '#059669', marginTop: 2 }}>
                  ยอดขาย F&B หน้าร้าน ({foodSharePct}%)
                </div>
              </div>

              {/* Box 4: Discounts */}
              <div
                style={{
                  background: '#FFF1F2',
                  borderRadius: 12,
                  padding: '14px 16px',
                  border: '1.5px solid #FECDD3',
                }}
              >
                <div style={{ fontSize: 11, fontWeight: 800, color: '#BE123C', textTransform: 'uppercase' }}>
                  4. ส่วนลดที่ให้
                </div>
                <div style={{ fontSize: 22, fontWeight: 900, color: '#BE123C', fontFamily: "'Barlow Condensed', sans-serif", marginTop: 4 }}>
                  -฿{totalDiscounts.toLocaleString()}
                </div>
                <div style={{ fontSize: 10.5, color: '#E11D48', marginTop: 2 }}>
                  โปรโมชัน & สิทธิเล่นฟรี
                </div>
              </div>

              {/* Box 5: Grand Real Total */}
              <div
                style={{
                  background: 'linear-gradient(135deg, #0F172A 0%, #1E293B 100%)',
                  borderRadius: 12,
                  padding: '14px 16px',
                  border: '1.5px solid #334155',
                  color: '#FFFFFF',
                  boxShadow: '0 4px 14px rgba(15, 23, 42, 0.2)',
                }}
              >
                <div style={{ fontSize: 11, fontWeight: 800, color: '#38BDF8', textTransform: 'uppercase' }}>
                  รายได้รวมสุทธิทั้งปาร์ตี้
                </div>
                <div style={{ fontSize: 24, fontWeight: 900, color: '#FFFFFF', fontFamily: "'Barlow Condensed', sans-serif", marginTop: 4 }}>
                  ฿{totalRealRevenue.toLocaleString()}
                </div>
                <div style={{ fontSize: 10.5, color: '#94A3B8', marginTop: 2 }}>
                  มัดจำ + เก็บหน้าแคชเชียร์ 100%
                </div>
              </div>
            </div>

            {/* Verification Spotlight Banner */}
            <div
              style={{
                marginTop: 16,
                padding: '12px 16px',
                background: '#F8FAFC',
                borderRadius: 10,
                border: '1px solid #E2E8F0',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: 10,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <div style={{ width: 32, height: 32, borderRadius: '50%', background: '#FEF3C7', color: '#B45309', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 14 }}>
                  <i className="fas fa-shield-halved" />
                </div>
                <div>
                  <div style={{ fontSize: 12.5, fontWeight: 800, color: '#0F172A' }}>
                    กรณีตรวจสอบมาตรฐาน (Audit Example: Serial 0000000107)
                  </div>
                  <div style={{ fontSize: 11, color: '#64748B' }}>
                    เกม "ความลับของวันที่ 7 ธันวาคม" (2 ผู้เล่น) : มัดจำ ฿600 + แคชเชียร์ ฿543 = รายได้จริงทั้งปาร์ตี้ ฿1,143 (ยอดเกมจริง ฿1,198) · รองรับสคริปต์ที่ไม่มีมัดจำ (฿0) และอัตรามัดจำเฉพาะของแต่ละเกมตามจริง
                  </div>
                </div>
              </div>
              <div style={{ fontSize: 11, fontWeight: 800, color: '#166534', background: '#DCFCE7', padding: '4px 10px', borderRadius: 6 }}>
                <i className="fas fa-check" style={{ marginRight: 4 }} />
                ยอดกระทบตรงตามหลักบัญชี
              </div>
            </div>
          </div>

          {/* Visual Charts Row */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))', gap: 14 }}>
            {/* Chart 1: Daily Revenue Stacked Bar */}
            <div
              style={{
                background: '#FFFFFF',
                borderRadius: 14,
                padding: '16px 20px',
                border: '1px solid #E2E8F0',
                borderTop: '3.5px solid #0078D4',
                boxShadow: '0 2px 8px rgba(0,0,0,0.03)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
                <div>
                  <div style={{ fontSize: 13.5, fontWeight: 800, color: '#0F172A' }}>
                    การรวมตัวของรายได้รายวัน (Daily Revenue Composition)
                  </div>
                  <div style={{ fontSize: 10.5, color: '#64748B' }}>
                    มัดจำล่วงหน้า (ม่วง) + เกมแคชเชียร์ (น้ำเงิน) + อาหาร (เขียว)
                  </div>
                </div>
                <div style={{ fontSize: 16, fontWeight: 900, color: '#0F172A', fontFamily: "'Barlow Condensed', sans-serif" }}>
                  ฿{totalRealRevenue.toLocaleString()}
                </div>
              </div>

              <ResponsiveContainer width="100%" height={230}>
                <BarChart data={dailyTrendData} margin={{ top: 10, right: 10, left: 0, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#F1F5F9" vertical={false} />
                  <XAxis dataKey="date" tick={{ fontSize: 10.5, fill: '#64748B' }} />
                  <YAxis tickFormatter={fmtMoney} tick={{ fontSize: 10.5, fill: '#64748B' }} width={42} />
                  <Tooltip
                    contentStyle={{ borderRadius: 10, border: '1px solid #E2E8F0', boxShadow: '0 4px 14px rgba(0,0,0,0.08)', fontSize: 12 }}
                    formatter={(val, name) => [`฿${Number(val).toLocaleString()}`, name]}
                  />
                  <Legend wrapperStyle={{ fontSize: 11, paddingTop: 6 }} />
                  <Bar dataKey="มัดจำ" name="มัดจำล่วงหน้า" stackId="a" fill="#8B5CF6" />
                  <Bar dataKey="ค่าเกมแคชเชียร์" name="ค่าเกมแคชเชียร์" stackId="a" fill="#0078D4" />
                  <Bar dataKey="ค่าอาหาร" name="ค่าอาหาร & เครื่องดื่ม" stackId="a" fill="#10B981" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>

            {/* Chart 2: Revenue Mix Pie */}
            <div
              style={{
                background: '#FFFFFF',
                borderRadius: 14,
                padding: '16px 20px',
                border: '1px solid #E2E8F0',
                borderTop: '3.5px solid #8B5CF6',
                boxShadow: '0 2px 8px rgba(0,0,0,0.03)',
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'space-between',
              }}
            >
              <div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
                  <div>
                    <div style={{ fontSize: 13.5, fontWeight: 800, color: '#0F172A' }}>
                      สัดส่วนโครงสร้างรายได้ 3 ฝั่ง (3-Way Revenue Share)
                    </div>
                    <div style={{ fontSize: 10.5, color: '#64748B' }}>
                      มัดจำ {depositSharePct}% · แคชเชียร์ {cashierSharePct}%
                    </div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <span style={{ fontSize: 11, fontWeight: 800, color: '#8B5CF6', background: '#EDE9FE', padding: '2px 8px', borderRadius: 4 }}>
                      มัดจำ ฿{totalAdvanceDeposit.toLocaleString()}
                    </span>
                  </div>
                </div>

                <div style={{ position: 'relative', width: '100%', height: 180 }}>
                  <ResponsiveContainer width="100%" height={180}>
                    <PieChart>
                      <Pie
                        data={pieData}
                        cx="50%"
                        cy="50%"
                        innerRadius={50}
                        outerRadius={75}
                        dataKey="value"
                        paddingAngle={3}
                      >
                        {pieData.map((entry, index) => (
                          <Cell key={`cell-${index}`} fill={entry.color} />
                        ))}
                      </Pie>
                      <Tooltip formatter={v => `฿${Number(v).toLocaleString()}`} contentStyle={{ fontSize: 12, borderRadius: 8 }} />
                    </PieChart>
                  </ResponsiveContainer>
                  <div
                    style={{
                      position: 'absolute',
                      top: '50%',
                      left: '50%',
                      transform: 'translate(-50%, -50%)',
                      textAlign: 'center',
                      pointerEvents: 'none',
                    }}
                  >
                    <div style={{ fontSize: 10, color: '#64748B', fontWeight: 700, textTransform: 'uppercase' }}>รวมจริง</div>
                    <div style={{ fontSize: 15, fontWeight: 900, color: '#0F172A', fontFamily: "'Barlow Condensed', sans-serif" }}>
                      ฿{fmtMoney(totalRealRevenue)}
                    </div>
                  </div>
                </div>
              </div>

              {/* Legend List */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, borderTop: '1px solid #F1F5F9', paddingTop: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 11.5 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span style={{ width: 8, height: 8, borderRadius: '50%', background: '#8B5CF6' }} />
                    <span style={{ color: '#475569', fontWeight: 600 }}>เงินมัดจำล่วงหน้า</span>
                  </div>
                  <strong style={{ color: '#8B5CF6' }}>฿{totalAdvanceDeposit.toLocaleString()} ({depositSharePct}%)</strong>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 11.5 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span style={{ width: 8, height: 8, borderRadius: '50%', background: '#0078D4' }} />
                    <span style={{ color: '#475569', fontWeight: 600 }}>ค่าเกมหน้าแคชเชียร์</span>
                  </div>
                  <strong style={{ color: '#0078D4' }}>฿{totalGameCashier.toLocaleString()} ({Math.round((totalGameCashier/(totalRealRevenue||1))*100)}%)</strong>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 11.5 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span style={{ width: 8, height: 8, borderRadius: '50%', background: '#10B981' }} />
                    <span style={{ color: '#475569', fontWeight: 600 }}>ค่าอาหาร & เครื่องดื่ม</span>
                  </div>
                  <strong style={{ color: '#10B981' }}>฿{foodRevenue.toLocaleString()} ({foodSharePct}%)</strong>
                </div>
              </div>
            </div>
          </div>

          {/* Script Revenue Reconciliation Table */}
          <div
            style={{
              background: '#FFFFFF',
              borderRadius: 14,
              padding: '16px 20px',
              border: '1px solid #E2E8F0',
              boxShadow: '0 2px 8px rgba(0,0,0,0.03)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
              <div>
                <div style={{ fontSize: 13.5, fontWeight: 800, color: '#0F172A' }}>
                  <i className="fas fa-table-list" style={{ color: '#0078D4', marginRight: 6 }} />
                  ตารางกระทบยอดรายได้แยกตามสคริปต์เกม (Script Economics Reconciliation)
                </div>
                <div style={{ fontSize: 11, color: '#64748B' }}>
                  ตรวจสอบยอดมัดจำ ค่าเกม และรายได้รวมสุทธิจริงของแต่ละสคริปต์
                </div>
              </div>
            </div>

            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
                <thead>
                  <tr style={{ background: '#F8FAFC', color: '#64748B', borderBottom: '1.5px solid #E2E8F0', textTransform: 'uppercase', fontSize: 11 }}>
                    <th style={{ padding: '8px 12px', textAlign: 'left' }}>สคริปต์เกม</th>
                    <th style={{ padding: '8px 10px', textAlign: 'center' }}>รอบเล่น</th>
                    <th style={{ padding: '8px 10px', textAlign: 'center' }}>ผู้เล่น</th>
                    <th style={{ padding: '8px 12px', textAlign: 'right' }}>มัดจำล่วงหน้า</th>
                    <th style={{ padding: '8px 12px', textAlign: 'right' }}>ค่าเกมแคชเชียร์</th>
                    <th style={{ padding: '8px 12px', textAlign: 'right' }}>ค่าอาหาร</th>
                    <th style={{ padding: '8px 12px', textAlign: 'right' }}>เก็บหน้าแคชเชียร์</th>
                    <th style={{ padding: '8px 12px', textAlign: 'right' }}>รายได้รวมสุทธิ</th>
                    <th style={{ padding: '8px 10px', textAlign: 'center' }}>สัดส่วนมัดจำ</th>
                  </tr>
                </thead>
                <tbody>
                  {scriptMatrix.map(s => {
                    const sDep = s.advanceDeposit || 0
                    const sTot = s.totalRevenue || 0
                    const sDepPct = sTot > 0 ? Math.round((sDep / sTot) * 100) : 0
                    return (
                      <tr key={s.name} style={{ borderBottom: '1px solid #F1F5F9' }}>
                        <td style={{ padding: '10px 12px', fontWeight: 800, color: '#0F172A' }}>
                          {s.name}
                        </td>
                        <td style={{ padding: '10px', textAlign: 'center', color: '#475569' }}>
                          {s.sessions} รอบ
                        </td>
                        <td style={{ padding: '10px', textAlign: 'center', color: '#475569' }}>
                          {s.players} คน
                        </td>
                        <td style={{ padding: '10px 12px', textAlign: 'right', color: '#8B5CF6', fontWeight: 700 }}>
                          ฿{sDep.toLocaleString()}
                        </td>
                        <td style={{ padding: '10px 12px', textAlign: 'right', color: '#0078D4', fontWeight: 700 }}>
                          ฿{(s.gameCashier || 0).toLocaleString()}
                        </td>
                        <td style={{ padding: '10px 12px', textAlign: 'right', color: '#10B981', fontWeight: 600 }}>
                          ฿{(s.foodRevenue || 0).toLocaleString()}
                        </td>
                        <td style={{ padding: '10px 12px', textAlign: 'right', color: '#0F172A', fontWeight: 700 }}>
                          ฿{(s.cashierRevenue || 0).toLocaleString()}
                        </td>
                        <td style={{ padding: '10px 12px', textAlign: 'right', fontWeight: 900, color: '#0F172A', fontSize: 13 }}>
                          ฿{sTot.toLocaleString()}
                        </td>
                        <td style={{ padding: '10px', textAlign: 'center' }}>
                          <span style={{ fontSize: 10.5, fontWeight: 700, padding: '2px 6px', borderRadius: 4, background: '#EDE9FE', color: '#6D28D9' }}>
                            {sDepPct}%
                          </span>
                        </td>
                      </tr>
                    )
                  })}
                  {scriptMatrix.length === 0 && (
                    <tr>
                      <td colSpan={9} style={{ padding: 24, textAlign: 'center', color: '#94A3B8' }}>
                        ไม่มีข้อมูลสคริปต์ในช่วงเวลานี้
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {activeView === 'scripts' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {/* Top Scripts Horizontal Bar Chart */}
          <div
            style={{
              background: '#FFFFFF',
              borderRadius: 14,
              padding: '16px 20px',
              border: '1px solid #E2E8F0',
              boxShadow: '0 2px 8px rgba(0,0,0,0.03)',
            }}
          >
            <div style={{ fontSize: 13.5, fontWeight: 800, color: '#0F172A', marginBottom: 4 }}>
              <i className="fas fa-chart-simple" style={{ color: '#0078D4', marginRight: 6 }} />
              เปรียบเทียบรายได้รวมและจำนวนรอบจัดแสดงรายสคริปต์
            </div>
            <div style={{ fontSize: 11, color: '#64748B', marginBottom: 12 }}>
              แสดง 8 สคริปต์ที่มีจำนวนรอบเล่นและรายได้สูงสุด
            </div>

            {scriptMatrix.length > 0 ? (
              <ResponsiveContainer width="100%" height={Math.max(220, Math.min(scriptMatrix.length, 8) * 38)}>
                <BarChart
                  data={scriptMatrix.slice(0, 8)}
                  layout="vertical"
                  margin={{ top: 5, right: 60, left: 20, bottom: 5 }}
                >
                  <CartesianGrid strokeDasharray="3 3" stroke="#F1F5F9" horizontal={false} />
                  <XAxis type="number" tickFormatter={fmtMoney} tick={{ fontSize: 10.5, fill: '#64748B' }} />
                  <YAxis type="category" dataKey="name" tick={{ fontSize: 11, fill: '#0F172A', fontWeight: 600 }} width={120} />
                  <Tooltip
                    formatter={(val, name) => [name === 'sessions' ? `${val} รอบ` : `฿${Number(val).toLocaleString()}`, name === 'sessions' ? 'จำนวนรอบ' : 'รายได้รวม']}
                    contentStyle={{ fontSize: 12, borderRadius: 8 }}
                  />
                  <Bar dataKey="totalRevenue" name="รายได้รวม" fill="#0078D4" radius={[0, 4, 4, 0]} />
                </BarChart>
              </ResponsiveContainer>
            ) : (
              <div style={{ padding: 30, textAlign: 'center', color: '#94A3B8' }}>ไม่มีข้อมูล</div>
            )}
          </div>

          {/* Full Script Performance Matrix Table */}
          <div
            style={{
              background: '#FFFFFF',
              borderRadius: 14,
              padding: '16px 20px',
              border: '1px solid #E2E8F0',
              boxShadow: '0 2px 8px rgba(0,0,0,0.03)',
            }}
          >
            <div style={{ fontSize: 13.5, fontWeight: 800, color: '#0F172A', marginBottom: 4 }}>
              <i className="fas fa-table-list" style={{ color: '#0D9488', marginRight: 6 }} />
              ตารางวิเคราะห์สคริปต์แบบละเอียด (Full Script Murder Intelligence Ledger)
            </div>
            <div style={{ fontSize: 11, color: '#64748B', marginBottom: 14 }}>
              ข้อมูลเจาะลึก: รอบเล่น, ผู้เล่น, ยอดค่าเกม, ค่าอาหาร, ARPU และคะแนนประเมินจริง
            </div>

            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
                <thead>
                  <tr style={{ background: '#F8FAFC', color: '#64748B', borderBottom: '1.5px solid #E2E8F0', textTransform: 'uppercase', fontSize: 11, letterSpacing: '0.04em' }}>
                    <th style={{ padding: '8px 10px', textAlign: 'center' }}>#</th>
                    <th style={{ padding: '8px 12px', textAlign: 'left' }}>สคริปต์</th>
                    <th style={{ padding: '8px 10px', textAlign: 'center' }}>ความยาก</th>
                    <th style={{ padding: '8px 10px', textAlign: 'center' }}>รอบเล่น</th>
                    <th style={{ padding: '8px 10px', textAlign: 'center' }}>ผู้เล่น</th>
                    <th style={{ padding: '8px 12px', textAlign: 'right' }}>ค่าเกม</th>
                    <th style={{ padding: '8px 12px', textAlign: 'right' }}>ค่า F&B</th>
                    <th style={{ padding: '8px 12px', textAlign: 'right' }}>รายได้รวม</th>
                    <th style={{ padding: '8px 12px', textAlign: 'right' }}>ARPU/คน</th>
                    <th style={{ padding: '8px 10px', textAlign: 'center' }}>CSAT รีวิว</th>
                  </tr>
                </thead>
                <tbody>
                  {scriptMatrix.map((g, idx) => (
                    <tr key={g.name} style={{ borderBottom: '1px solid #F1F5F9' }}>
                      <td style={{ padding: '10px', textAlign: 'center', fontWeight: 800, color: '#64748B' }}>
                        {idx + 1}
                      </td>
                      <td style={{ padding: '10px 12px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                          {g.image ? (
                            <img src={convertImg(g.image, 60)} alt="" style={{ width: 28, height: 38, borderRadius: 5, objectFit: 'cover' }} />
                          ) : (
                            <div style={{ width: 28, height: 38, borderRadius: 5, background: '#E2E8F0', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#94A3B8', fontSize: 12 }}>
                              <i className="fas fa-masks-theater" />
                            </div>
                          )}
                          <div>
                            <div style={{ fontWeight: 800, color: '#0F172A' }}>{g.name}</div>
                            <div style={{ fontSize: 10.5, color: '#64748B' }}>{g.playersStr}</div>
                          </div>
                        </div>
                      </td>
                      <td style={{ padding: '10px', textAlign: 'center' }}>
                        <span style={{ fontSize: 10.5, fontWeight: 700, padding: '2px 8px', borderRadius: 6, ...getDiffBadgeStyle(g.difficulty) }}>
                          {g.difficulty}
                        </span>
                      </td>
                      <td style={{ padding: '10px', textAlign: 'center', fontWeight: 800, color: '#0F172A' }}>
                        {g.sessions}
                      </td>
                      <td style={{ padding: '10px', textAlign: 'center', color: '#475569' }}>
                        {g.players}
                      </td>
                      <td style={{ padding: '10px 12px', textAlign: 'right', color: '#0078D4', fontWeight: 700 }}>
                        ฿{g.gameRevenue.toLocaleString()}
                      </td>
                      <td style={{ padding: '10px 12px', textAlign: 'right', color: '#10B981', fontWeight: 700 }}>
                        ฿{g.foodRevenue.toLocaleString()}
                      </td>
                      <td style={{ padding: '10px 12px', textAlign: 'right', fontWeight: 900, color: '#0F172A' }}>
                        ฿{g.totalRevenue.toLocaleString()}
                      </td>
                      <td style={{ padding: '10px 12px', textAlign: 'right', fontWeight: 800, color: '#059669' }}>
                        ฿{g.arpu.toLocaleString()}
                      </td>
                      <td style={{ padding: '10px', textAlign: 'center' }}>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontWeight: 800, color: '#D97706', fontSize: 11.5 }}>
                          <i className="fas fa-star" style={{ fontSize: 10 }} />
                          {g.rating}
                          <span style={{ fontSize: 9.5, color: '#94A3B8', fontWeight: 500 }}>({g.evalCount})</span>
                        </span>
                      </td>
                    </tr>
                  ))}
                  {scriptMatrix.length === 0 && (
                    <tr>
                      <td colSpan={10} style={{ padding: 24, textAlign: 'center', color: '#94A3B8' }}>
                        ไม่มีข้อมูลสคริปต์
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ── VIEW 3: FOOD & BEVERAGE ANALYTICS (อาหาร & เครื่องดื่ม) ── */}
      {activeView === 'fb' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {/* F&B Top Cards */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 }}>
            <div style={{ background: '#FFFFFF', borderRadius: 12, border: '1px solid #E2E8F0', padding: '14px 16px', borderTop: '3.5px solid #10B981' }}>
              <div style={{ fontSize: 11, fontWeight: 800, color: '#64748B', textTransform: 'uppercase' }}>ยอดขาย F&B รวม</div>
              <div style={{ fontSize: 24, fontWeight: 900, color: '#10B981', fontFamily: "'Barlow Condensed', sans-serif", marginTop: 2 }}>
                ฿{foodRevenue.toLocaleString()}
              </div>
              <div style={{ fontSize: 11, color: '#64748B', marginTop: 3 }}>
                คิดเป็น {foodSharePct}% ของยอดขายทั้งหมด
              </div>
            </div>

            <div style={{ background: '#FFFFFF', borderRadius: 12, border: '1px solid #E2E8F0', padding: '14px 16px', borderTop: '3.5px solid #0078D4' }}>
              <div style={{ fontSize: 11, fontWeight: 800, color: '#64748B', textTransform: 'uppercase' }}>จำนวนชิ้นที่จำหน่าย</div>
              <div style={{ fontSize: 24, fontWeight: 900, color: '#0078D4', fontFamily: "'Barlow Condensed', sans-serif", marginTop: 2 }}>
                {foodMatrix.reduce((s, f) => s + f.qty, 0).toLocaleString()} <span style={{ fontSize: 13, fontWeight: 600, color: '#64748B' }}>ชิ้น</span>
              </div>
              <div style={{ fontSize: 11, color: '#64748B', marginTop: 3 }}>
                จากทั้งหมด {foodMatrix.length} รายการเมนู
              </div>
            </div>

            <div style={{ background: '#FFFFFF', borderRadius: 12, border: '1px solid #E2E8F0', padding: '14px 16px', borderTop: '3.5px solid #F59E0B' }}>
              <div style={{ fontSize: 11, fontWeight: 800, color: '#64748B', textTransform: 'uppercase' }}>F&B ต่อรอบเล่น (AOV)</div>
              <div style={{ fontSize: 24, fontWeight: 900, color: '#F59E0B', fontFamily: "'Barlow Condensed', sans-serif", marginTop: 2 }}>
                ฿{avgFbPerSession.toLocaleString()} <span style={{ fontSize: 13, fontWeight: 600, color: '#64748B' }}>/ รอบ</span>
              </div>
              <div style={{ fontSize: 11, color: '#64748B', marginTop: 3 }}>
                อัตราการสั่ง (Attachment) {fbAttachmentRate}%
              </div>
            </div>
          </div>

          {/* F&B Ranking Horizontal Chart */}
          <div
            style={{
              background: '#FFFFFF',
              borderRadius: 14,
              padding: '16px 20px',
              border: '1px solid #E2E8F0',
              boxShadow: '0 2px 8px rgba(0,0,0,0.03)',
            }}
          >
            <div style={{ fontSize: 13.5, fontWeight: 800, color: '#0F172A', marginBottom: 4 }}>
              <i className="fas fa-burger" style={{ color: '#10B981', marginRight: 6 }} />
              จัดอันดับเมนูอาหาร & เครื่องดื่มตามยอดขาย (Top F&B Revenue SKUs)
            </div>
            <div style={{ fontSize: 11, color: '#64748B', marginBottom: 12 }}>
              เปรียบเทียบยอดขายรวมของแต่ละเมนู
            </div>

            {foodMatrix.length > 0 ? (
              <ResponsiveContainer width="100%" height={Math.max(200, Math.min(foodMatrix.length, 10) * 36)}>
                <BarChart data={foodMatrix.slice(0, 10)} layout="vertical" margin={{ top: 5, right: 60, left: 20, bottom: 5 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#F1F5F9" horizontal={false} />
                  <XAxis type="number" tickFormatter={fmtMoney} tick={{ fontSize: 10.5, fill: '#64748B' }} />
                  <YAxis type="category" dataKey="name" tick={{ fontSize: 11, fill: '#0F172A', fontWeight: 600 }} width={110} />
                  <Tooltip formatter={val => `฿${Number(val).toLocaleString()}`} contentStyle={{ fontSize: 12, borderRadius: 8 }} />
                  <Bar dataKey="revenue" name="ยอดขายรวม" fill="#10B981" radius={[0, 4, 4, 0]} />
                </BarChart>
              </ResponsiveContainer>
            ) : (
              <div style={{ padding: 24, textAlign: 'center', color: '#94A3B8' }}>ไม่มีรายการอาหารในช่วงเวลานี้</div>
            )}
          </div>

          {/* F&B Ledger Table */}
          <div
            style={{
              background: '#FFFFFF',
              borderRadius: 14,
              padding: '16px 20px',
              border: '1px solid #E2E8F0',
              boxShadow: '0 2px 8px rgba(0,0,0,0.03)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
              <div style={{ fontSize: 13.5, fontWeight: 800, color: '#0F172A' }}>
                <i className="fas fa-list-check" style={{ color: '#0078D4', marginRight: 6 }} />
                ตารางยอดจำหน่ายสินค้าทั้งหมด
              </div>
              <button
                type="button"
                onClick={() => { setReportType('fb'); setReportOpen(true) }}
                style={{
                  padding: '6px 14px',
                  borderRadius: 8,
                  background: 'linear-gradient(135deg, #10B981 0%, #059669 100%)',
                  color: '#FFFFFF',
                  border: 'none',
                  fontSize: 12,
                  fontWeight: 800,
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  boxShadow: '0 2px 6px rgba(16, 185, 129, 0.25)',
                  transition: 'all 0.15s ease'
                }}
              >
                <i className="fas fa-file-excel" />
                <span>Export F&B CSV</span>
              </button>
            </div>

            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
                <thead>
                  <tr style={{ background: '#F8FAFC', color: '#64748B', borderBottom: '1.5px solid #E2E8F0', textTransform: 'uppercase', fontSize: 11 }}>
                    <th style={{ padding: '8px 10px', textAlign: 'center' }}>#</th>
                    <th style={{ padding: '8px 12px', textAlign: 'left' }}>ชื่อเมนูอาหาร / เครื่องดื่ม</th>
                    <th style={{ padding: '8px 12px', textAlign: 'center' }}>จำนวนที่ขายได้</th>
                    <th style={{ padding: '8px 12px', textAlign: 'right' }}>ราคาต่อหน่วย</th>
                    <th style={{ padding: '8px 12px', textAlign: 'right' }}>ยอดขายรวม</th>
                    <th style={{ padding: '8px 12px', textAlign: 'center' }}>สัดส่วนยอด F&B</th>
                  </tr>
                </thead>
                <tbody>
                  {foodMatrix.map((f, idx) => {
                    const share = foodRevenue > 0 ? Math.round((f.revenue / foodRevenue) * 100) : 0
                    return (
                      <tr key={f.name} style={{ borderBottom: '1px solid #F1F5F9' }}>
                        <td style={{ padding: '10px', textAlign: 'center', fontWeight: 800, color: '#64748B' }}>{idx + 1}</td>
                        <td style={{ padding: '10px 12px', fontWeight: 800, color: '#0F172A' }}>{f.name}</td>
                        <td style={{ padding: '10px 12px', textAlign: 'center', fontWeight: 800, color: '#0078D4' }}>{f.qty} ชิ้น</td>
                        <td style={{ padding: '10px 12px', textAlign: 'right', color: '#475569' }}>฿{f.avgPrice.toLocaleString()}</td>
                        <td style={{ padding: '10px 12px', textAlign: 'right', fontWeight: 900, color: '#10B981' }}>฿{f.revenue.toLocaleString()}</td>
                        <td style={{ padding: '10px 12px', textAlign: 'center' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, justifyContent: 'center' }}>
                            <div style={{ width: 50, height: 6, borderRadius: 3, background: '#E2E8F0', overflow: 'hidden' }}>
                              <div style={{ width: `${share}%`, height: '100%', background: '#10B981' }} />
                            </div>
                            <span style={{ fontSize: 11, fontWeight: 700, color: '#64748B' }}>{share}%</span>
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ── VIEW 4: OPERATIONS & DM MATRIX (DM & การใช้ห้อง) ── */}
      {activeView === 'ops' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {/* Peak Operational Hours Bar Chart */}
          <div
            style={{
              background: '#FFFFFF',
              borderRadius: 14,
              padding: '16px 20px',
              border: '1px solid #E2E8F0',
              boxShadow: '0 2px 8px rgba(0,0,0,0.03)',
            }}
          >
            <div style={{ fontSize: 13.5, fontWeight: 800, color: '#0F172A', marginBottom: 4 }}>
              <i className="fas fa-clock" style={{ color: '#0078D4', marginRight: 6 }} />
              ช่วงเวลาเปิดห้องยอดนิยม (Peak Operating Hours Distribution)
            </div>
            <div style={{ fontSize: 11, color: '#64748B', marginBottom: 12 }}>
              ช่วยวางแผนจัดตารางเวร DM และบริหารความจุห้องเล่น
            </div>

            <ResponsiveContainer width="100%" height={220}>
              <BarChart data={peakHoursData} margin={{ top: 10, right: 10, left: 0, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#F1F5F9" vertical={false} />
                <XAxis dataKey="hour" tick={{ fontSize: 11, fill: '#64748B' }} />
                <YAxis tick={{ fontSize: 11, fill: '#64748B' }} width={30} />
                <Tooltip
                  formatter={(val, name) => [name === 'sessions' ? `${val} รอบ` : `฿${Number(val).toLocaleString()}`, name === 'sessions' ? 'จำนวนรอบ' : 'รายได้']}
                  contentStyle={{ fontSize: 12, borderRadius: 8 }}
                />
                <Bar dataKey="sessions" name="จำนวนรอบ" fill="#0078D4" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>

          {/* Room Utilization Cards Row */}
          <div>
            <div style={{ fontSize: 13, fontWeight: 800, color: '#0F172A', marginBottom: 8 }}>
              <i className="fas fa-door-open" style={{ color: '#0D9488', marginRight: 6 }} />
              ประสิทธิภาพการใช้งานห้องจัดแสดง (Room Utilization & Revenue)
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 }}>
              {roomMatrix.map(r => {
                const share = totalRevenue > 0 ? Math.round((r.revenue / totalRevenue) * 100) : 0
                return (
                  <div
                    key={r.name}
                    style={{
                      background: '#FFFFFF',
                      borderRadius: 12,
                      border: '1px solid #E2E8F0',
                      padding: '14px 16px',
                      boxShadow: '0 1px 3px rgba(0,0,0,0.02)',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                      <span style={{ fontSize: 13, fontWeight: 800, color: '#0F172A' }}>{r.name}</span>
                      <span style={{ fontSize: 10.5, fontWeight: 700, padding: '2px 8px', borderRadius: 10, background: '#EFF6FF', color: '#0078D4' }}>
                        {r.sessions} รอบ
                      </span>
                    </div>
                    <div style={{ fontSize: 20, fontWeight: 900, color: '#0078D4', fontFamily: "'Barlow Condensed', sans-serif", marginTop: 4 }}>
                      ฿{r.revenue.toLocaleString()}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 11, color: '#64748B', marginTop: 4 }}>
                      <span>ผู้เล่นรวม {r.players} คน</span>
                      <span>สัดส่วน {share}%</span>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>

          {/* DM Performance Ledger */}
          <div
            style={{
              background: '#FFFFFF',
              borderRadius: 14,
              padding: '16px 20px',
              border: '1px solid #E2E8F0',
              boxShadow: '0 2px 8px rgba(0,0,0,0.03)',
            }}
          >
            <div style={{ fontSize: 13.5, fontWeight: 800, color: '#0F172A', marginBottom: 4 }}>
              <i className="fas fa-crown" style={{ color: '#EC4899', marginRight: 6 }} />
              ตารางสมรรถนะการจัดแสดงของ DM (Dungeon Master Operational Ledger)
            </div>
            <div style={{ fontSize: 11, color: '#64748B', marginBottom: 12 }}>
              แสดงจำนวนรอบจัดแสดง, ผู้เล่นที่ดูแล, ยอดขายที่บริหาร และคะแนน CSAT จากลูกค้า
            </div>

            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
                <thead>
                  <tr style={{ background: '#F8FAFC', color: '#64748B', borderBottom: '1.5px solid #E2E8F0', textTransform: 'uppercase', fontSize: 11 }}>
                    <th style={{ padding: '8px 10px', textAlign: 'center' }}>#</th>
                    <th style={{ padding: '8px 12px', textAlign: 'left' }}>ชื่อ DM</th>
                    <th style={{ padding: '8px 12px', textAlign: 'center' }}>จำนวนรอบจัดแสดง</th>
                    <th style={{ padding: '8px 12px', textAlign: 'center' }}>ผู้เล่นที่ดูแล</th>
                    <th style={{ padding: '8px 12px', textAlign: 'right' }}>รายได้รวมที่บริหาร</th>
                    <th style={{ padding: '8px 12px', textAlign: 'center' }}>คะแนน CSAT</th>
                  </tr>
                </thead>
                <tbody>
                  {dmMatrix.map((dm, idx) => (
                    <tr key={dm.name} style={{ borderBottom: '1px solid #F1F5F9' }}>
                      <td style={{ padding: '10px', textAlign: 'center', fontWeight: 800, color: '#64748B' }}>{idx + 1}</td>
                      <td style={{ padding: '10px 12px', fontWeight: 800, color: '#0F172A' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <i className="fas fa-user-tie" style={{ color: '#64748B', fontSize: 12 }} />
                          <span>{dm.name}</span>
                        </div>
                      </td>
                      <td style={{ padding: '10px 12px', textAlign: 'center', fontWeight: 800, color: '#0078D4' }}>{dm.sessions} รอบ</td>
                      <td style={{ padding: '10px 12px', textAlign: 'center', color: '#475569' }}>{dm.players} คน</td>
                      <td style={{ padding: '10px 12px', textAlign: 'right', fontWeight: 900, color: '#0F172A' }}>฿{dm.revenue.toLocaleString()}</td>
                      <td style={{ padding: '10px 12px', textAlign: 'center' }}>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontWeight: 800, color: '#EC4899', fontSize: 12 }}>
                          <i className="fas fa-star" style={{ fontSize: 10 }} />
                          {dm.rating} / 5
                          <span style={{ fontSize: 10, color: '#94A3B8' }}>({dm.evalCount})</span>
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ── VIEW 5: BOOKING FUNNEL (การจอง & กรวยแปลงสภาพ) ── */}
      {activeView === 'bookings' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {/* Funnel Pipeline Visual Cards */}
          <div>
            <div style={{ fontSize: 13, fontWeight: 800, color: '#0F172A', marginBottom: 8 }}>
              <i className="fas fa-filter-circle-dollar" style={{ color: '#8B5CF6', marginRight: 6 }} />
              ขั้นตอนการจองและการแปลงสภาพ (Booking Funnel Pipeline)
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10 }}>
              {[
                { stage: '1. สร้างการจอง', count: totalBookingsCount, color: '#0284C7', icon: 'fa-calendar-plus', sub: 'ทั้งหมดในระบบ' },
                { stage: '2. รอชำระมัดจำ', count: waitingBookings, color: '#F59E0B', icon: 'fa-clock', sub: 'กำลังรวมตี้' },
                { stage: '3. แอดมินยืนยัน', count: confirmedBookings, color: '#3B82F6', icon: 'fa-check-to-slot', sub: 'เปิดรับผู้เล่นต่อ' },
                { stage: '4. ล็อกห้องสำเร็จ', count: lockedBookings, color: '#10B981', icon: 'fa-lock', sub: 'ชำระมัดจำครบ' },
                { stage: '5. ปาร์ตี้ล่ม/ยกเลิก', count: collapsedBookings, color: '#EF4444', icon: 'fa-ban', sub: 'ชำระไม่ทันกำหนด' },
              ].map(f => (
                <div
                  key={f.stage}
                  style={{
                    background: '#FFFFFF',
                    borderRadius: 12,
                    border: '1px solid #E2E8F0',
                    borderTop: `3.5px solid ${f.color}`,
                    padding: '12px 14px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <span style={{ fontSize: 11, fontWeight: 800, color: '#64748B' }}>{f.stage}</span>
                    <i className={`fas ${f.icon}`} style={{ color: f.color, fontSize: 12 }} />
                  </div>
                  <div style={{ fontSize: 22, fontWeight: 900, color: '#0F172A', fontFamily: "'Barlow Condensed', sans-serif", marginTop: 4 }}>
                    {f.count} <span style={{ fontSize: 12, fontWeight: 600, color: '#64748B' }}>ปาร์ตี้</span>
                  </div>
                  <div style={{ fontSize: 10.5, color: '#64748B', marginTop: 2 }}>{f.sub}</div>
                </div>
              ))}
            </div>
          </div>

          {/* Bookings Summary Row */}
          <div
            style={{
              background: '#FFFFFF',
              borderRadius: 14,
              padding: '16px 20px',
              border: '1px solid #E2E8F0',
              boxShadow: '0 2px 8px rgba(0,0,0,0.03)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
              <div style={{ fontSize: 13.5, fontWeight: 800, color: '#0F172A' }}>
                <i className="fas fa-calendar-check" style={{ color: '#0078D4', marginRight: 6 }} />
                รายการการจองล่าสุดในระบบ (Recent Bookings Ledger)
              </div>
              {onGoTab && (
                <button
                  type="button"
                  onClick={() => onGoTab('bookings')}
                  style={{
                    padding: '5px 12px',
                    borderRadius: 8,
                    background: '#F1F5F9',
                    color: '#0078D4',
                    border: '1px solid #CBD5E1',
                    fontSize: 11.5,
                    fontWeight: 700,
                    cursor: 'pointer',
                  }}
                >
                  จัดการการจองทั้งหมด <i className="fas fa-arrow-right" style={{ fontSize: 10 }} />
                </button>
              )}
            </div>

            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
                <thead>
                  <tr style={{ background: '#F8FAFC', color: '#64748B', borderBottom: '1.5px solid #E2E8F0', textTransform: 'uppercase', fontSize: 11 }}>
                    <th style={{ padding: '8px 12px', textAlign: 'left' }}>สคริปต์</th>
                    <th style={{ padding: '8px 12px', textAlign: 'left' }}>วันที่ & เวลา</th>
                    <th style={{ padding: '8px 12px', textAlign: 'left' }}>หัวหน้าตี้</th>
                    <th style={{ padding: '8px 12px', textAlign: 'center' }}>สมาชิก</th>
                    <th style={{ padding: '8px 12px', textAlign: 'center' }}>สถานะ</th>
                    <th style={{ padding: '8px 12px', textAlign: 'right' }}>มัดจำรวม</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredBookings.slice(0, 10).map(b => {
                    const paidMembers = b.members?.filter(m => m.paidDeposit)?.length || 0
                    const maxM = b.maxMembers || 6
                    return (
                      <tr key={b.id} style={{ borderBottom: '1px solid #F1F5F9' }}>
                        <td style={{ padding: '10px 12px', fontWeight: 800, color: '#0F172A' }}>
                          {b.gameName || 'ไม่ระบุสคริปต์'}
                        </td>
                        <td style={{ padding: '10px 12px', color: '#475569' }}>
                          {b.date} · {b.time} น.
                        </td>
                        <td style={{ padding: '10px 12px', color: '#0F172A', fontWeight: 600 }}>
                          {b.leaderName || 'ไม่ระบุ'}
                        </td>
                        <td style={{ padding: '10px 12px', textAlign: 'center' }}>
                          <span style={{ fontWeight: 700, color: paidMembers >= maxM ? '#10B981' : '#0F172A' }}>
                            {b.members?.length || 0} / {maxM} คน
                          </span>
                          <span style={{ fontSize: 10, color: '#64748B', display: 'block' }}>
                            มัดจำ {paidMembers} คน
                          </span>
                        </td>
                        <td style={{ padding: '10px 12px', textAlign: 'center' }}>
                          <span
                            style={{
                              fontSize: 10.5,
                              fontWeight: 700,
                              padding: '2px 8px',
                              borderRadius: 6,
                              background: b.status === 'locked' ? '#DCFCE7' : b.status === 'confirmed' ? '#EFF6FF' : b.status === 'collapsed' ? '#FEE2E2' : '#FEF3C7',
                              color: b.status === 'locked' ? '#166534' : b.status === 'confirmed' ? '#1D4ED8' : b.status === 'collapsed' ? '#991B1B' : '#B45309',
                            }}
                          >
                            {b.status === 'locked' ? 'ล็อกห้องแล้ว' : b.status === 'confirmed' ? 'ยืนยันแล้ว' : b.status === 'collapsed' ? 'ปาร์ตี้ล่ม' : 'รอชำระมัดจำ'}
                          </span>
                        </td>
                        <td style={{ padding: '10px 12px', textAlign: 'right', fontWeight: 900, color: '#0078D4' }}>
                          ฿{((paidMembers + (b.paidEmptySeats?.length || 0)) * (Number(b.depositAmount) || 0)).toLocaleString()}
                        </td>
                      </tr>
                    )
                  })}
                  {filteredBookings.length === 0 && (
                    <tr>
                      <td colSpan={6} style={{ padding: 24, textAlign: 'center', color: '#94A3B8' }}>
                        ไม่มีข้อมูลการจองในช่วงเวลานี้
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ── VIEW 6: CUSTOMER BEHAVIOR ANALYTICS (วิเคราะห์พฤติกรรมลูกค้า) ── */}
      {activeView === 'customers' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>

          {/* Banner: Power BI Customer Intelligence Suite */}
          <div
            style={{
              background: 'linear-gradient(135deg, #0F172A 0%, #1E293B 100%)',
              borderRadius: 14,
              padding: '18px 22px',
              color: '#FFFFFF',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 16,
              boxShadow: '0 4px 14px rgba(15, 23, 42, 0.15)',
              border: '1px solid #334155',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
              <div
                style={{
                  width: 44,
                  height: 44,
                  borderRadius: 12,
                  background: 'linear-gradient(135deg, #38BDF8 0%, #0284C7 100%)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontSize: 20,
                  color: '#FFFFFF',
                  boxShadow: '0 4px 12px rgba(56, 189, 248, 0.3)',
                }}
              >
                <i className="fas fa-users-gear" />
              </div>
              <div>
                <div style={{ fontSize: 17, fontWeight: 900, letterSpacing: '-0.02em', display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span>การวิเคราะห์พฤติกรรมลูกค้าเชิงลึก (Customer Behavior Analytics)</span>
                  <span style={{ fontSize: 10.5, fontWeight: 700, padding: '2px 8px', borderRadius: 999, background: 'rgba(56, 189, 248, 0.2)', color: '#38BDF8', border: '1px solid rgba(56, 189, 248, 0.4)' }}>
                    Power BI Engine
                  </span>
                </div>
                <div style={{ fontSize: 11.5, color: '#94A3B8', marginTop: 2 }}>
                  เจาะลึก 10 มิติ: RFM Segmentation, การเล่นซ้ำ, วัน-เวลาที่ชอบมาเล่น, ขนาดปาร์ตี้, สไตล์การจ่ายเงิน, F&B Attachment และแนวเกมโปรด
                </div>
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <div style={{ textAlign: 'right' }}>
                <div style={{ fontSize: 10.5, color: '#94A3B8' }}>ผู้เล่นในช่วงเวลาที่เลือก</div>
                <div style={{ fontSize: 19, fontWeight: 900, color: '#38BDF8', fontFamily: "'Barlow Condensed', sans-serif" }}>
                  {customerAnalytics.uniquePlayersCount} คน
                </div>
              </div>
              <div style={{ height: 26, width: 1, background: '#334155' }} />
              <div style={{ textAlign: 'right' }}>
                <div style={{ fontSize: 10.5, color: '#94A3B8' }}>อัตราเล่นซ้ำ (Repeat Rate)</div>
                <div style={{ fontSize: 19, fontWeight: 900, color: '#10B981', fontFamily: "'Barlow Condensed', sans-serif" }}>
                  {customerAnalytics.repeatRate}%
                </div>
              </div>
            </div>
          </div>

          {/* Row 1: 5 Micro KPI Tiles */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}>
            <div style={{ background: '#FFFFFF', borderRadius: 12, padding: '14px 16px', border: '1px solid #E2E8F0', borderTop: '3.5px solid #0078D4', boxShadow: '0 2px 6px rgba(0,0,0,0.02)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontSize: 11, fontWeight: 800, color: '#64748B', textTransform: 'uppercase' }}>ผู้เล่นที่มีการเคลื่อนไหว</span>
                <i className="fas fa-users" style={{ color: '#0078D4', fontSize: 13 }} />
              </div>
              <div style={{ fontSize: 24, fontWeight: 900, color: '#0F172A', fontFamily: "'Barlow Condensed', sans-serif", marginTop: 4 }}>
                {customerAnalytics.uniquePlayersCount} <span style={{ fontSize: 13, fontWeight: 600, color: '#64748B' }}>คน</span>
              </div>
              <div style={{ fontSize: 10.5, color: '#64748B', marginTop: 4 }}>
                จากสมาชิกลงทะเบียนทั้งหมด {members.length} คน
              </div>
            </div>

            <div style={{ background: '#FFFFFF', borderRadius: 12, padding: '14px 16px', border: '1px solid #E2E8F0', borderTop: '3.5px solid #10B981', boxShadow: '0 2px 6px rgba(0,0,0,0.02)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontSize: 11, fontWeight: 800, color: '#64748B', textTransform: 'uppercase' }}>อัตราการเล่นซ้ำ (Repeat Rate)</span>
                <i className="fas fa-rotate-right" style={{ color: '#10B981', fontSize: 13 }} />
              </div>
              <div style={{ fontSize: 24, fontWeight: 900, color: '#0F172A', fontFamily: "'Barlow Condensed', sans-serif", marginTop: 4 }}>
                {customerAnalytics.repeatRate}%
              </div>
              <div style={{ fontSize: 10.5, color: '#059669', fontWeight: 700, marginTop: 4 }}>
                ลูกค้าประจำ {customerAnalytics.returningCount} คน · ลูกค้าใหม่ {customerAnalytics.newCount} คน
              </div>
            </div>

            <div style={{ background: '#FFFFFF', borderRadius: 12, padding: '14px 16px', border: '1px solid #E2E8F0', borderTop: '3.5px solid #8B5CF6', boxShadow: '0 2px 6px rgba(0,0,0,0.02)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontSize: 11, fontWeight: 800, color: '#64748B', textTransform: 'uppercase' }}>ความถี่รอบเฉลี่ย (Cycle)</span>
                <i className="fas fa-calendar-days" style={{ color: '#8B5CF6', fontSize: 13 }} />
              </div>
              <div style={{ fontSize: 24, fontWeight: 900, color: '#0F172A', fontFamily: "'Barlow Condensed', sans-serif", marginTop: 4 }}>
                {customerAnalytics.avgDaysBetweenVisits} <span style={{ fontSize: 13, fontWeight: 600, color: '#64748B' }}>วัน</span>
              </div>
              <div style={{ fontSize: 10.5, color: '#6D28D9', fontWeight: 700, marginTop: 4 }}>
                ระยะห่างเฉลี่ยระหว่างการกลับมาเล่นซ้ำ
              </div>
            </div>

            <div style={{ background: '#FFFFFF', borderRadius: 12, padding: '14px 16px', border: '1px solid #E2E8F0', borderTop: '3.5px solid #F59E0B', boxShadow: '0 2px 6px rgba(0,0,0,0.02)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontSize: 11, fontWeight: 800, color: '#64748B', textTransform: 'uppercase' }}>สั่ง F&B ระหว่างเล่น</span>
                <i className="fas fa-burger" style={{ color: '#F59E0B', fontSize: 13 }} />
              </div>
              <div style={{ fontSize: 24, fontWeight: 900, color: '#0F172A', fontFamily: "'Barlow Condensed', sans-serif", marginTop: 4 }}>
                {customerAnalytics.playerFbAttachmentRate}%
              </div>
              <div style={{ fontSize: 10.5, color: '#D97706', fontWeight: 700, marginTop: 4 }}>
                เฉลี่ย ฿{customerAnalytics.avgFbPerDiner} / คนที่สั่งอาหาร
              </div>
            </div>

            <div style={{ background: '#FFFFFF', borderRadius: 12, padding: '14px 16px', border: '1px solid #E2E8F0', borderTop: '3.5px solid #EC4899', boxShadow: '0 2px 6px rgba(0,0,0,0.02)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontSize: 11, fontWeight: 800, color: '#64748B', textTransform: 'uppercase' }}>กลุ่ม VIP แฟนพันธุ์แท้</span>
                <i className="fas fa-crown" style={{ color: '#EC4899', fontSize: 13 }} />
              </div>
              <div style={{ fontSize: 24, fontWeight: 900, color: '#0F172A', fontFamily: "'Barlow Condensed', sans-serif", marginTop: 4 }}>
                {customerAnalytics.rfmTable[0]?.count || 0} <span style={{ fontSize: 13, fontWeight: 600, color: '#64748B' }}>คน</span>
              </div>
              <div style={{ fontSize: 10.5, color: '#BE185D', fontWeight: 700, marginTop: 4 }}>
                สร้างรายได้สะสม ฿{(customerAnalytics.rfmTable[0]?.revenue || 0).toLocaleString()}
              </div>
            </div>
          </div>

          {/* Row 2: RFM Segmentation Matrix Table */}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr', gap: 14 }}>
            <div
              style={{
                background: '#FFFFFF',
                borderRadius: 14,
                padding: '16px 20px',
                border: '1px solid #E2E8F0',
                borderTop: '3.5px solid #7C3AED',
                boxShadow: '0 2px 8px rgba(0,0,0,0.03)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6, flexWrap: 'wrap', gap: 8 }}>
                <div>
                  <div style={{ fontSize: 14, fontWeight: 800, color: '#0F172A', display: 'flex', alignItems: 'center', gap: 8 }}>
                    <i className="fas fa-layer-group" style={{ color: '#7C3AED' }} />
                    <span>ตารางแบ่งส่วนพฤติกรรมลูกค้า RFM (Recency, Frequency, Monetary)</span>
                  </div>
                  <div style={{ fontSize: 11, color: '#64748B' }}>
                    จัดกลุ่มลูกค้าตามความถี่ ยอดใช้จ่าย และความสดใหม่ของการมาเยือน เพื่อกำหนดกลยุทธ์การตลาดและบริหารความสัมพันธ์
                  </div>
                </div>
                <span style={{ fontSize: 11, fontWeight: 700, padding: '3px 9px', borderRadius: 6, background: '#F5F3FF', color: '#7C3AED', border: '1px solid #DDD6FE' }}>
                  6 Segment Cohorts
                </span>
              </div>

              <div style={{ overflowX: 'auto', marginTop: 10 }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                  <thead>
                    <tr style={{ background: '#F8FAFC', color: '#64748B', borderBottom: '1.5px solid #E2E8F0', fontSize: 11, textTransform: 'uppercase' }}>
                      <th style={{ padding: '8px 12px', textAlign: 'left' }}>กลุ่มลูกค้า (Segment)</th>
                      <th style={{ padding: '8px 12px', textAlign: 'left' }}>เงื่อนไขพฤติกรรม</th>
                      <th style={{ padding: '8px 12px', textAlign: 'center' }}>จำนวน (คน)</th>
                      <th style={{ padding: '8px 12px', textAlign: 'center' }}>สัดส่วนลูกค้า</th>
                      <th style={{ padding: '8px 12px', textAlign: 'right' }}>รายได้รวมสะสม</th>
                      <th style={{ padding: '8px 12px', textAlign: 'center' }}>สัดส่วนรายได้</th>
                      <th style={{ padding: '8px 12px', textAlign: 'right' }}>ARPU (เฉลี่ย/คน)</th>
                      <th style={{ padding: '8px 12px', textAlign: 'left' }}>กลยุทธ์และข้อเสนอแนะ</th>
                    </tr>
                  </thead>
                  <tbody>
                    {customerAnalytics.rfmTable.map(seg => (
                      <tr key={seg.key} style={{ borderBottom: '1px solid #F1F5F9' }}>
                        <td style={{ padding: '10px 12px', fontWeight: 800 }}>
                          <span
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 6,
                              padding: '3px 8px',
                              borderRadius: 6,
                              background: `${seg.color}15`,
                              color: seg.color,
                              fontSize: 11.5,
                              fontWeight: 800,
                              border: `1px solid ${seg.color}35`,
                            }}
                          >
                            <i className={`fas ${seg.icon}`} style={{ fontSize: 11 }} />
                            <span>{seg.name}</span>
                          </span>
                        </td>
                        <td style={{ padding: '10px 12px', color: '#475569', fontSize: 11.5 }}>
                          {seg.desc}
                        </td>
                        <td style={{ padding: '10px 12px', textAlign: 'center', fontWeight: 800, color: '#0F172A' }}>
                          {seg.count} คน
                        </td>
                        <td style={{ padding: '10px 12px', textAlign: 'center' }}>
                          <span style={{ fontSize: 11, fontWeight: 700, padding: '2px 6px', borderRadius: 4, background: '#F1F5F9', color: '#475569' }}>
                            {seg.share}%
                          </span>
                        </td>
                        <td style={{ padding: '10px 12px', textAlign: 'right', fontWeight: 900, color: '#0078D4', fontFamily: "'Barlow Condensed', sans-serif", fontSize: 13 }}>
                          ฿{seg.revenue.toLocaleString()}
                        </td>
                        <td style={{ padding: '10px 12px', textAlign: 'center' }}>
                          <span
                            style={{
                              fontSize: 11,
                              fontWeight: 800,
                              padding: '2px 6px',
                              borderRadius: 4,
                              background: seg.revShare >= 25 ? '#DCFCE7' : '#EFF6FF',
                              color: seg.revShare >= 25 ? '#166534' : '#1D4ED8',
                            }}
                          >
                            {seg.revShare}%
                          </span>
                        </td>
                        <td style={{ padding: '10px 12px', textAlign: 'right', fontWeight: 800, color: '#0F172A' }}>
                          ฿{seg.avgSpend.toLocaleString()}
                        </td>
                        <td style={{ padding: '10px 12px', color: '#334155', fontSize: 11 }}>
                          <span style={{ background: '#F8FAFC', padding: '3px 8px', borderRadius: 6, border: '1px solid #E2E8F0', display: 'inline-block' }}>
                            {seg.strategy}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>

          {/* Row 3: Retention Donut & Play Frequency Distribution */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))', gap: 14 }}>
            {/* Visual: New vs Returning Customers */}
            <div
              style={{
                background: '#FFFFFF',
                borderRadius: 14,
                padding: '16px 20px',
                border: '1px solid #E2E8F0',
                borderTop: '3.5px solid #10B981',
                boxShadow: '0 2px 8px rgba(0,0,0,0.03)',
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'space-between',
              }}
            >
              <div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
                  <div style={{ fontSize: 13.5, fontWeight: 800, color: '#0F172A', display: 'flex', alignItems: 'center', gap: 8 }}>
                    <i className="fas fa-chart-pie" style={{ color: '#10B981' }} />
                    <span>สัดส่วนลูกค้าใหม่ vs. ลูกค้าประจำ (Retention Ratio)</span>
                  </div>
                  <span style={{ fontSize: 11, fontWeight: 700, padding: '2px 8px', borderRadius: 4, background: '#DCFCE7', color: '#166534' }}>
                    Repeat: {customerAnalytics.repeatRate}%
                  </span>
                </div>
                <div style={{ fontSize: 11, color: '#64748B', marginBottom: 12 }}>
                  เปรียบเทียบผู้เล่นที่มาเล่นครั้งแรก กับผู้เล่นที่แวะเวียนกลับมาเล่นซ้ำในช่วงเวลาที่เลือก
                </div>

                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', position: 'relative' }}>
                  <ResponsiveContainer width="100%" height={210}>
                    <PieChart>
                      <Pie
                        data={customerAnalytics.newVsReturningData}
                        dataKey="value"
                        nameKey="name"
                        cx="50%"
                        cy="50%"
                        innerRadius={55}
                        outerRadius={85}
                        paddingAngle={3}
                      >
                        {customerAnalytics.newVsReturningData.map(entry => (
                          <Cell key={entry.name} fill={entry.color} />
                        ))}
                      </Pie>
                      <Tooltip formatter={(val, name) => [`${val} คน`, name]} />
                    </PieChart>
                  </ResponsiveContainer>
                  <div style={{ position: 'absolute', textAlign: 'center', pointerEvents: 'none' }}>
                    <div style={{ fontSize: 22, fontWeight: 900, color: '#0F172A', fontFamily: "'Barlow Condensed', sans-serif" }}>
                      {customerAnalytics.repeatRate}%
                    </div>
                    <div style={{ fontSize: 10, color: '#64748B', fontWeight: 700 }}>อัตราเล่นซ้ำ</div>
                  </div>
                </div>
              </div>

              <div style={{ display: 'flex', justifyContent: 'space-around', borderTop: '1px solid #F1F5F9', paddingTop: 10, marginTop: 4 }}>
                {customerAnalytics.newVsReturningData.map(d => (
                  <div key={d.name} style={{ textAlign: 'center' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 11, color: '#64748B', justifyContent: 'center' }}>
                      <span style={{ width: 8, height: 8, borderRadius: '50%', background: d.color }} />
                      <span>{d.name}</span>
                    </div>
                    <div style={{ fontSize: 15, fontWeight: 900, color: '#0F172A', fontFamily: "'Barlow Condensed', sans-serif", marginTop: 2 }}>
                      {d.value} คน ({d.pct}%)
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Visual: Play Frequency Cohorts */}
            <div
              style={{
                background: '#FFFFFF',
                borderRadius: 14,
                padding: '16px 20px',
                border: '1px solid #E2E8F0',
                borderTop: '3.5px solid #0078D4',
                boxShadow: '0 2px 8px rgba(0,0,0,0.03)',
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'space-between',
              }}
            >
              <div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
                  <div style={{ fontSize: 13.5, fontWeight: 800, color: '#0F172A', display: 'flex', alignItems: 'center', gap: 8 }}>
                    <i className="fas fa-chart-column" style={{ color: '#0078D4' }} />
                    <span>การกระจายตัวตามความถี่การเล่น (Play Frequency Cohorts)</span>
                  </div>
                  <span style={{ fontSize: 11, fontWeight: 700, padding: '2px 8px', borderRadius: 4, background: '#EFF6FF', color: '#1D4ED8' }}>
                    Lifetime Depth
                  </span>
                </div>
                <div style={{ fontSize: 11, color: '#64748B', marginBottom: 12 }}>
                  จำนวนผู้เล่นแบ่งตามจำนวนรอบสืบคดีที่เคยลงเล่นในประวัติร้าน
                </div>

                <ResponsiveContainer width="100%" height={210}>
                  <BarChart data={customerAnalytics.frequencyCohorts} margin={{ top: 10, right: 10, left: -10, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#F1F5F9" vertical={false} />
                    <XAxis dataKey="cohort" tick={{ fontSize: 10.5, fill: '#64748B' }} />
                    <YAxis tick={{ fontSize: 10.5, fill: '#64748B' }} />
                    <Tooltip
                      formatter={(val, name) => [name === 'count' ? `${val} คน` : `฿${Number(val).toLocaleString()}`, name === 'count' ? 'จำนวนผู้เล่น' : 'รายได้รวม']}
                      contentStyle={{ fontSize: 12, borderRadius: 8 }}
                    />
                    <Bar dataKey="count" name="จำนวนผู้เล่น" fill="#0078D4" radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>

              <div style={{ fontSize: 11, color: '#64748B', borderTop: '1px solid #F1F5F9', paddingTop: 8, marginTop: 4, display: 'flex', justifyContent: 'space-between' }}>
                <span>ผู้เล่นประจำ (3 รอบขึ้นไป): {customerAnalytics.frequencyCohorts.slice(2).reduce((s, c) => s + c.count, 0)} คน</span>
                <span style={{ fontWeight: 700, color: '#0078D4' }}>สร้างรายได้สะสม ฿{customerAnalytics.frequencyCohorts.slice(2).reduce((s, c) => s + c.revenue, 0).toLocaleString()}</span>
              </div>
            </div>
          </div>

          {/* Row 4: Day-of-Week & Time Slot Behavior */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))', gap: 14 }}>
            {/* Visual: Day of Week Behavior */}
            <div
              style={{
                background: '#FFFFFF',
                borderRadius: 14,
                padding: '16px 20px',
                border: '1px solid #E2E8F0',
                borderTop: '3.5px solid #0284C7',
                boxShadow: '0 2px 8px rgba(0,0,0,0.03)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4, flexWrap: 'wrap', gap: 6 }}>
                <div style={{ fontSize: 13.5, fontWeight: 800, color: '#0F172A', display: 'flex', alignItems: 'center', gap: 8 }}>
                  <i className="fas fa-calendar-week" style={{ color: '#0284C7' }} />
                  <span>พฤติกรรมตามวันในสัปดาห์ (Day of Week Distribution)</span>
                </div>
                <div style={{ display: 'flex', gap: 4 }}>
                  <span style={{ fontSize: 10.5, fontWeight: 800, padding: '2px 8px', borderRadius: 4, background: '#EFF6FF', color: '#0369A1' }}>
                    ศุกร์-อาทิตย์ {customerAnalytics.weekendPct}%
                  </span>
                  <span style={{ fontSize: 10.5, fontWeight: 700, padding: '2px 8px', borderRadius: 4, background: '#F1F5F9', color: '#475569' }}>
                    จันทร์-พฤหัสฯ {customerAnalytics.weekdayPct}%
                  </span>
                </div>
              </div>
              <div style={{ fontSize: 11, color: '#64748B', marginBottom: 12 }}>
                จำนวนรอบจัดแสดงและผู้เล่นที่เข้าใช้บริการแยกตามวัน จันทร์ ถึง อาทิตย์
              </div>

              <ResponsiveContainer width="100%" height={210}>
                <BarChart data={customerAnalytics.dayBehavior} margin={{ top: 10, right: 10, left: -10, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#F1F5F9" vertical={false} />
                  <XAxis dataKey="day" tick={{ fontSize: 11, fill: '#0F172A', fontWeight: 600 }} />
                  <YAxis tick={{ fontSize: 10.5, fill: '#64748B' }} />
                  <Tooltip
                    formatter={(val, name) => [name === 'sessions' ? `${val} รอบ` : name === 'players' ? `${val} คน` : `฿${Number(val).toLocaleString()}`, name === 'sessions' ? 'จำนวนรอบ' : name === 'players' ? 'จำนวนผู้เล่น' : 'รายได้รวม']}
                    contentStyle={{ fontSize: 12, borderRadius: 8 }}
                  />
                  <Bar dataKey="sessions" name="จำนวนรอบ" fill="#0284C7" radius={[4, 4, 0, 0]} />
                  <Bar dataKey="players" name="จำนวนผู้เล่น" fill="#38BDF8" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>

            {/* Visual: Preferred Time Slots */}
            <div
              style={{
                background: '#FFFFFF',
                borderRadius: 14,
                padding: '16px 20px',
                border: '1px solid #E2E8F0',
                borderTop: '3.5px solid #F59E0B',
                boxShadow: '0 2px 8px rgba(0,0,0,0.03)',
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'space-between',
              }}
            >
              <div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
                  <div style={{ fontSize: 13.5, fontWeight: 800, color: '#0F172A', display: 'flex', alignItems: 'center', gap: 8 }}>
                    <i className="fas fa-clock" style={{ color: '#F59E0B' }} />
                    <span>ช่วงเวลายอดนิยมในการเข้าเล่น (Time Slot Bands)</span>
                  </div>
                  <span style={{ fontSize: 11, fontWeight: 700, padding: '2px 8px', borderRadius: 4, background: '#FEF3C7', color: '#B45309' }}>
                    3 Time Bands
                  </span>
                </div>
                <div style={{ fontSize: 11, color: '#64748B', marginBottom: 14 }}>
                  ช่วงเวลาที่ลูกค้าเลือกเล่นมากที่สุด (บ่าย, เย็น, ดึก)
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {customerAnalytics.timeSlots.map(slot => {
                    const totalSess = totalSessions || 1
                    const sharePct = Math.round((slot.sessions / totalSess) * 100)
                    return (
                      <div
                        key={slot.slot}
                        style={{
                          background: '#F8FAFC',
                          borderRadius: 10,
                          padding: '12px 14px',
                          border: '1px solid #E2E8F0',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                          <div style={{ width: 34, height: 34, borderRadius: 8, background: `${slot.color}15`, color: slot.color, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 14 }}>
                            <i className={`fas ${slot.icon}`} />
                          </div>
                          <div>
                            <div style={{ fontSize: 12.5, fontWeight: 800, color: '#0F172A' }}>{slot.slot}</div>
                            <div style={{ fontSize: 10.5, color: '#64748B' }}>
                              ผู้เล่น {slot.players} คน · รายได้ ฿{slot.revenue.toLocaleString()}
                            </div>
                          </div>
                        </div>
                        <div style={{ textAlign: 'right' }}>
                          <div style={{ fontSize: 16, fontWeight: 900, color: slot.color, fontFamily: "'Barlow Condensed', sans-serif" }}>
                            {slot.sessions} รอบ
                          </div>
                          <span style={{ fontSize: 10, fontWeight: 700, color: '#64748B', background: '#FFFFFF', padding: '1px 6px', borderRadius: 4, border: '1px solid #E2E8F0' }}>
                            {sharePct}% ของรอบทั้งหมด
                          </span>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>

              <div style={{ fontSize: 11, color: '#64748B', borderTop: '1px solid #F1F5F9', paddingTop: 8, marginTop: 10 }}>
                กลยุทธ์: หากต้องการเพิ่มยอดในวันธรรมดา แนะนำจัดโปรโมชัน Early Bird ช่วงบ่าย (13:00 - 16:00)
              </div>
            </div>
          </div>

          {/* Row 5: Group Dynamics & Payment Styles */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))', gap: 14 }}>
            {/* Visual: Party Size Dynamics */}
            <div
              style={{
                background: '#FFFFFF',
                borderRadius: 14,
                padding: '16px 20px',
                border: '1px solid #E2E8F0',
                borderTop: '3.5px solid #8B5CF6',
                boxShadow: '0 2px 8px rgba(0,0,0,0.03)',
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'space-between',
              }}
            >
              <div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
                  <div style={{ fontSize: 13.5, fontWeight: 800, color: '#0F172A', display: 'flex', alignItems: 'center', gap: 8 }}>
                    <i className="fas fa-people-group" style={{ color: '#8B5CF6' }} />
                    <span>ขนาดกลุ่มและสไตล์การรวมตี้ (Party Size Preference)</span>
                  </div>
                  <span style={{ fontSize: 11, fontWeight: 700, padding: '2px 8px', borderRadius: 4, background: '#EDE9FE', color: '#6D28D9' }}>
                    เฉลี่ย {avgPartySize} คน/ตี้
                  </span>
                </div>
                <div style={{ fontSize: 11, color: '#64748B', marginBottom: 12 }}>
                  พฤติกรรมการรวมกลุ่มของผู้เล่น: กลุ่มเล็ก (4-5 คน), กลุ่มมาตรฐาน (6-7 คน), กลุ่มใหญ่ (8+ คน)
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {customerAnalytics.partySizeGroups.map(group => {
                    const totalS = totalSessions || 1
                    const pPct = Math.round((group.sessions / totalS) * 100)
                    return (
                      <div
                        key={group.label}
                        style={{
                          background: '#F8FAFC',
                          borderRadius: 10,
                          padding: '12px 14px',
                          border: '1px solid #E2E8F0',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                        }}
                      >
                        <div>
                          <div style={{ fontSize: 12.5, fontWeight: 800, color: '#0F172A' }}>{group.label}</div>
                          <div style={{ fontSize: 10.5, color: '#64748B' }}>{group.desc}</div>
                        </div>
                        <div style={{ textAlign: 'right' }}>
                          <div style={{ fontSize: 16, fontWeight: 900, color: group.color, fontFamily: "'Barlow Condensed', sans-serif" }}>
                            {group.sessions} รอบ ({pPct}%)
                          </div>
                          <div style={{ fontSize: 10.5, color: '#64748B' }}>
                            ผู้เล่น {group.players} คน · ฿{group.revenue.toLocaleString()}
                          </div>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>

              <div style={{ fontSize: 11, color: '#64748B', borderTop: '1px solid #F1F5F9', paddingTop: 8, marginTop: 10 }}>
                insight: ตี้ขนาด 6-7 คนเป็นกลุ่มหลักของร้าน แนะนำสคริปต์สืบคดีที่รองรับ 6-7 ผู้เล่นเป็นอันดับแรก
              </div>
            </div>

            {/* Visual: Group Payment Dynamics */}
            <div
              style={{
                background: '#FFFFFF',
                borderRadius: 14,
                padding: '16px 20px',
                border: '1px solid #E2E8F0',
                borderTop: '3.5px solid #059669',
                boxShadow: '0 2px 8px rgba(0,0,0,0.03)',
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'space-between',
              }}
            >
              <div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
                  <div style={{ fontSize: 13.5, fontWeight: 800, color: '#0F172A', display: 'flex', alignItems: 'center', gap: 8 }}>
                    <i className="fas fa-wallet" style={{ color: '#059669' }} />
                    <span>พฤติกรรมการชำระเงินของกลุ่ม (Group Payment Dynamics)</span>
                  </div>
                  <span style={{ fontSize: 11, fontWeight: 700, padding: '2px 8px', borderRadius: 4, background: '#D1FAE5', color: '#047857' }}>
                    Financing Style
                  </span>
                </div>
                <div style={{ fontSize: 11, color: '#64748B', marginBottom: 14 }}>
                  สัดส่วนการแยกจ่ายเงินรายคน vs. หัวหน้าตี้/ตัวแทนโอนเหมาทั้งกลุ่ม
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  <div style={{ background: '#F8FAFC', borderRadius: 10, padding: '14px', border: '1px solid #E2E8F0' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <i className="fas fa-users-viewfinder" style={{ color: '#0078D4' }} />
                        <span style={{ fontSize: 12.5, fontWeight: 800, color: '#0F172A' }}>แยกโอนของตัวเองแต่ละคน (Split Bill)</span>
                      </div>
                      <span style={{ fontSize: 16, fontWeight: 900, color: '#0078D4', fontFamily: "'Barlow Condensed', sans-serif" }}>
                        {customerAnalytics.splitPayPct}%
                      </span>
                    </div>
                    <div style={{ width: '100%', height: 6, borderRadius: 3, background: '#E2E8F0', overflow: 'hidden' }}>
                      <div style={{ width: `${customerAnalytics.splitPayPct}%`, background: '#0078D4', height: '100%' }} />
                    </div>
                    <div style={{ fontSize: 10.5, color: '#64748B', marginTop: 4 }}>
                      ผู้เล่นสแกน QR Code เพื่อจ่ายเฉพาะส่วนของตนเองผ่านระบบ POS PromptPay สุ่มเศษสตางค์
                    </div>
                  </div>

                  <div style={{ background: '#F8FAFC', borderRadius: 10, padding: '14px', border: '1px solid #E2E8F0' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <i className="fas fa-hand-holding-dollar" style={{ color: '#059669' }} />
                        <span style={{ fontSize: 12.5, fontWeight: 800, color: '#0F172A' }}>หัวหน้าตี้เลี้ยง / โอนเหมา (Host Pay)</span>
                      </div>
                      <span style={{ fontSize: 16, fontWeight: 900, color: '#059669', fontFamily: "'Barlow Condensed', sans-serif" }}>
                        {customerAnalytics.hostPayPct}%
                      </span>
                    </div>
                    <div style={{ width: '100%', height: 6, borderRadius: 3, background: '#E2E8F0', overflow: 'hidden' }}>
                      <div style={{ width: `${customerAnalytics.hostPayPct}%`, background: '#059669', height: '100%' }} />
                    </div>
                    <div style={{ fontSize: 10.5, color: '#64748B', marginTop: 4 }}>
                      มีตัวแทนตี้ 1 คนโอนเหมาครอบคลุมเพื่อนในโต๊ะ (รวมค่าเกมและค่าอาหาร)
                    </div>
                  </div>
                </div>
              </div>

              <div style={{ fontSize: 11, color: '#64748B', borderTop: '1px solid #F1F5F9', paddingTop: 8, marginTop: 10 }}>
                ระบบ POS ของ SOFUN CLUB รองรับทั้งการแยกโอนและโอนเหมาพร้อมกันอย่างแม่นยำ
              </div>
            </div>
          </div>

          {/* Row 6: Favorite Story Genres & Top Spenders Leaderboard */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))', gap: 14 }}>
            {/* Visual: Favorite Story Genres */}
            <div
              style={{
                background: '#FFFFFF',
                borderRadius: 14,
                padding: '16px 20px',
                border: '1px solid #E2E8F0',
                borderTop: '3.5px solid #EC4899',
                boxShadow: '0 2px 8px rgba(0,0,0,0.03)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
                <div style={{ fontSize: 13.5, fontWeight: 800, color: '#0F172A', display: 'flex', alignItems: 'center', gap: 8 }}>
                  <i className="fas fa-masks-theater" style={{ color: '#EC4899' }} />
                  <span>แนวเรื่องและสไตล์ที่ลูกค้าชอบ (Preferred Story Genres)</span>
                </div>
                <span style={{ fontSize: 11, fontWeight: 700, padding: '2px 8px', borderRadius: 4, background: '#FCE7F3', color: '#BE185D' }}>
                  Top Genres
                </span>
              </div>
              <div style={{ fontSize: 11, color: '#64748B', marginBottom: 12 }}>
                แนวสืบคดียอดนิยมที่ผู้เล่นเลือกเล่นมากที่สุด (นับตามจำนวนผู้เล่นที่ร่วมเล่น)
              </div>

              {customerAnalytics.topGenres.length > 0 ? (
                <ResponsiveContainer width="100%" height={Math.max(200, customerAnalytics.topGenres.length * 36)}>
                  <BarChart data={customerAnalytics.topGenres} layout="vertical" margin={{ top: 5, right: 30, left: 10, bottom: 5 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#F1F5F9" horizontal={false} />
                    <XAxis type="number" tick={{ fontSize: 10.5, fill: '#64748B' }} />
                    <YAxis type="category" dataKey="name" tick={{ fontSize: 11, fill: '#0F172A', fontWeight: 600 }} width={95} />
                    <Tooltip
                      formatter={(val, name) => [name === 'players' ? `${val} คน` : `฿${Number(val).toLocaleString()}`, name === 'players' ? 'ผู้เล่น' : 'รายได้']}
                      contentStyle={{ fontSize: 12, borderRadius: 8 }}
                    />
                    <Bar dataKey="players" name="ผู้เล่น" fill="#EC4899" radius={[0, 4, 4, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              ) : (
                <div style={{ padding: 24, textAlign: 'center', color: '#94A3B8' }}>ไม่มีข้อมูลแนวเกม</div>
              )}
            </div>

            {/* Visual: Top 10 High-Value Customers */}
            <div
              style={{
                background: '#FFFFFF',
                borderRadius: 14,
                padding: '16px 20px',
                border: '1px solid #E2E8F0',
                borderTop: '3.5px solid #F59E0B',
                boxShadow: '0 2px 8px rgba(0,0,0,0.03)',
                gridColumn: 'span 2',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6, flexWrap: 'wrap', gap: 8 }}>
                <div>
                  <div style={{ fontSize: 14, fontWeight: 800, color: '#0F172A', display: 'flex', alignItems: 'center', gap: 8 }}>
                    <i className="fas fa-trophy" style={{ color: '#F59E0B' }} />
                    <span>ทำเนียบสุดยอดลูกค้ามูลค่าสูงสุด (Top 10 High-Value Customers)</span>
                  </div>
                  <div style={{ fontSize: 11, color: '#64748B' }}>
                    รายชื่อลูกค้าที่มียอดใช้จ่ายและจำนวนรอบเล่นสูงสุดในช่วงเวลาที่เลือก พร้อมข้อมูล F&B Attachment และสคริปต์โปรด
                  </div>
                </div>
                <span style={{ fontSize: 11, fontWeight: 700, padding: '3px 8px', borderRadius: 6, background: '#FEF3C7', color: '#B45309', border: '1px solid #FDE68A' }}>
                  Leaderboard
                </span>
              </div>

              <div style={{ overflowX: 'auto', marginTop: 10 }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                  <thead>
                    <tr style={{ background: '#F8FAFC', color: '#64748B', borderBottom: '1.5px solid #E2E8F0', fontSize: 11, textTransform: 'uppercase' }}>
                      <th style={{ padding: '8px 12px', textAlign: 'left' }}>อันดับ</th>
                      <th style={{ padding: '8px 12px', textAlign: 'left' }}>ลูกค้า / ผู้เล่น</th>
                      <th style={{ padding: '8px 12px', textAlign: 'center' }}>ระดับสมาชิก</th>
                      <th style={{ padding: '8px 12px', textAlign: 'center' }}>รอบเล่นช่วงนี้</th>
                      <th style={{ padding: '8px 12px', textAlign: 'center' }}>รอบเล่นสะสม</th>
                      <th style={{ padding: '8px 12px', textAlign: 'right' }}>ยอดค่าเกม</th>
                      <th style={{ padding: '8px 12px', textAlign: 'right' }}>ยอดค่าอาหาร (F&B)</th>
                      <th style={{ padding: '8px 12px', textAlign: 'right' }}>ยอดรวมสุทธิ</th>
                      <th style={{ padding: '8px 12px', textAlign: 'center' }}>สัดส่วน F&B</th>
                      <th style={{ padding: '8px 12px', textAlign: 'left' }}>สคริปต์ที่เล่น</th>
                      <th style={{ padding: '8px 12px', textAlign: 'center' }}>มาเยือนล่าสุด</th>
                    </tr>
                  </thead>
                  <tbody>
                    {customerAnalytics.topCustomers.map(player => (
                      <tr key={player.uid} style={{ borderBottom: '1px solid #F1F5F9' }}>
                        <td style={{ padding: '10px 12px' }}>
                          <span
                            style={{
                              width: 22,
                              height: 22,
                              borderRadius: '50%',
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              fontSize: 11,
                              fontWeight: 900,
                              background: player.rank === 1 ? '#FEF3C7' : player.rank === 2 ? '#F1F5F9' : player.rank === 3 ? '#FFEDD5' : '#F8FAFC',
                              color: player.rank === 1 ? '#B45309' : player.rank === 2 ? '#475569' : player.rank === 3 ? '#C2410C' : '#64748B',
                              border: '1px solid #E2E8F0',
                            }}
                          >
                            {player.rank}
                          </span>
                        </td>
                        <td style={{ padding: '10px 12px' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            {player.avatar ? (
                              <img src={convertImg(player.avatar, 50)} alt="" style={{ width: 28, height: 28, borderRadius: '50%', objectFit: 'cover' }} />
                            ) : (
                              <div style={{ width: 28, height: 28, borderRadius: '50%', background: '#E2E8F0', color: '#64748B', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 11, fontWeight: 700 }}>
                                {player.name.charAt(0)}
                              </div>
                            )}
                            <div>
                              <div style={{ fontWeight: 800, color: '#0F172A' }}>{player.name}</div>
                              <div style={{ fontSize: 10, color: '#64748B' }}>
                                {player.isNew ? 'ลูกค้าใหม่' : 'ลูกค้าประจำ'}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td style={{ padding: '10px 12px', textAlign: 'center' }}>
                          <span
                            style={{
                              fontSize: 10.5,
                              fontWeight: 700,
                              padding: '2px 8px',
                              borderRadius: 4,
                              background: player.tier === 'Gold' ? '#FEF3C7' : player.tier === 'Silver' ? '#F1F5F9' : '#EFF6FF',
                              color: player.tier === 'Gold' ? '#B45309' : player.tier === 'Silver' ? '#475569' : '#1D4ED8',
                            }}
                          >
                            {player.tier || 'ทั่วไป'}
                          </span>
                        </td>
                        <td style={{ padding: '10px 12px', textAlign: 'center', fontWeight: 800, color: '#0F172A' }}>
                          {player.periodSessions} รอบ
                        </td>
                        <td style={{ padding: '10px 12px', textAlign: 'center', color: '#64748B', fontWeight: 600 }}>
                          {player.lifetimeSessions} รอบ
                        </td>
                        <td style={{ padding: '10px 12px', textAlign: 'right', color: '#0078D4', fontWeight: 700 }}>
                          ฿{player.gameSpend.toLocaleString()}
                        </td>
                        <td style={{ padding: '10px 12px', textAlign: 'right', color: '#10B981', fontWeight: 700 }}>
                          ฿{player.foodSpend.toLocaleString()}
                        </td>
                        <td style={{ padding: '10px 12px', textAlign: 'right', fontWeight: 900, color: '#0F172A', fontFamily: "'Barlow Condensed', sans-serif", fontSize: 13 }}>
                          ฿{player.periodSpend.toLocaleString()}
                        </td>
                        <td style={{ padding: '10px 12px', textAlign: 'center' }}>
                          <span
                            style={{
                              fontSize: 10.5,
                              fontWeight: 700,
                              padding: '2px 6px',
                              borderRadius: 4,
                              background: player.fbAttachment > 20 ? '#DCFCE7' : '#F1F5F9',
                              color: player.fbAttachment > 20 ? '#166534' : '#64748B',
                            }}
                          >
                            {player.fbAttachment}%
                          </span>
                        </td>
                        <td style={{ padding: '10px 12px', color: '#475569', fontSize: 11.5 }}>
                          <span style={{ background: '#F8FAFC', padding: '2px 6px', borderRadius: 4, border: '1px solid #E2E8F0' }}>
                            {player.favoriteScript}
                          </span>
                        </td>
                        <td style={{ padding: '10px 12px', textAlign: 'center', color: '#64748B', fontSize: 11 }}>
                          {player.lastSeen}
                        </td>
                      </tr>
                    ))}
                    {customerAnalytics.topCustomers.length === 0 && (
                      <tr>
                        <td colSpan={11} style={{ padding: 24, textAlign: 'center', color: '#94A3B8' }}>
                          ไม่มีข้อมูลลูกค้าในช่วงเวลานี้
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── POWER BI TRANSACTION LEDGER (ตารางประวัติธุรกรรม & บิลการเงิน) ── */}
      <div
        style={{
          background: '#FFFFFF',
          borderRadius: 14,
          padding: '16px 20px',
          border: '1px solid #E2E8F0',
          boxShadow: '0 2px 8px rgba(0,0,0,0.03)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10, marginBottom: 12 }}>
          <div>
            <div style={{ fontSize: 13.5, fontWeight: 800, color: '#0F172A' }}>
              <i className="fas fa-receipt" style={{ color: '#0078D4', marginRight: 6 }} />
              ตารางธุรกรรมการเงินและบิลแคชเชียร์ (Power BI Transaction Ledger)
            </div>
            <div style={{ fontSize: 11, color: '#64748B', marginTop: 2 }}>
              ค้นหาและกรองรายละเอียดรายการชำระเงินจริงจากแคชเชียร์ POS
            </div>
          </div>

          {/* Search Box & Quick Filters */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div style={{ position: 'relative' }}>
              <i className="fas fa-search" style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: '#94A3B8', fontSize: 11 }} />
              <input
                type="text"
                placeholder="ค้นหาสคริปต์, DM, ห้อง..."
                value={ledgerSearch}
                onChange={e => setLedgerSearch(e.target.value)}
                style={{
                  height: 32,
                  padding: '0 10px 0 28px',
                  borderRadius: 8,
                  border: '1px solid #CBD5E1',
                  fontSize: 12,
                  color: '#0F172A',
                  outline: 'none',
                  width: 170,
                }}
              />
            </div>

            <select
              value={ledgerFilter}
              onChange={e => setLedgerFilter(e.target.value)}
              style={{
                height: 32,
                padding: '0 8px',
                borderRadius: 8,
                border: '1px solid #CBD5E1',
                fontSize: 12,
                color: '#0F172A',
                background: '#FFFFFF',
                cursor: 'pointer',
                outline: 'none',
              }}
            >
              <option value="ALL">ทั้งหมด ({filteredPayments.length})</option>
              <option value="with_deposit">มีเงินมัดจำล่วงหน้า</option>
              <option value="with_food">เฉพาะมีสั่งอาหาร</option>
              <option value="game_only">เฉพาะค่าเกม</option>
            </select>

            {onGoTab && (
              <button
                type="button"
                onClick={() => onGoTab('history')}
                style={{
                  height: 32,
                  padding: '0 12px',
                  borderRadius: 8,
                  background: '#F1F5F9',
                  color: '#0078D4',
                  border: '1px solid #CBD5E1',
                  fontSize: 11.5,
                  fontWeight: 700,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                }}
              >
                <span>ดูบิลทั้งหมด</span>
                <i className="fas fa-arrow-right" style={{ fontSize: 10 }} />
              </button>
            )}
          </div>
        </div>

        {/* Ledger Table with Complete 100% Economic Columns */}
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
            <thead>
              <tr style={{ background: '#F8FAFC', color: '#64748B', borderBottom: '1.5px solid #E2E8F0', textTransform: 'uppercase', fontSize: 11 }}>
                <th style={{ padding: '8px 10px', textAlign: 'left' }}>รหัสบิล (Serial)</th>
                <th style={{ padding: '8px 10px', textAlign: 'left' }}>วันเวลา</th>
                <th style={{ padding: '8px 12px', textAlign: 'left' }}>สคริปต์เกม</th>
                <th style={{ padding: '8px 8px', textAlign: 'left' }}>ห้อง</th>
                <th style={{ padding: '8px 8px', textAlign: 'left' }}>DM</th>
                <th style={{ padding: '8px 8px', textAlign: 'center' }}>ผู้เล่น</th>
                <th style={{ padding: '8px 10px', textAlign: 'right' }}>มัดจำล่วงหน้า</th>
                <th style={{ padding: '8px 10px', textAlign: 'right' }}>เกมแคชเชียร์</th>
                <th style={{ padding: '8px 10px', textAlign: 'right' }}>ค่าอาหาร</th>
                <th style={{ padding: '8px 10px', textAlign: 'right' }}>ส่วนลด</th>
                <th style={{ padding: '8px 10px', textAlign: 'right' }}>เก็บหน้าแคชเชียร์</th>
                <th style={{ padding: '8px 12px', textAlign: 'right', background: '#F1F5F9' }}>รายได้รวมสุทธิทั้งปาร์ตี้</th>
              </tr>
            </thead>
            <tbody>
              {filteredLedgerPayments.slice(0, 20).map(p => {
                const dt = p.openAt?.toDate?.() || (p.openAt?.seconds ? new Date(p.openAt.seconds * 1000) : (p.openAt ? new Date(p.openAt) : null)) ||
                           p.playedAt?.toDate?.() || (p.playedAt?.seconds ? new Date(p.playedAt.seconds * 1000) : (p.playedAt ? new Date(p.playedAt) : null)) ||
                           p.paidAt?.toDate?.() || (p.paidAt ? new Date(p.paidAt) : null)
                const serialStr = p.serial ? `#${p.serial}` : (p.id ? `#${p.id.slice(0, 6)}` : '-')
                return (
                  <tr
                    key={p.id}
                    onClick={() => onGoTab && onGoTab('history')}
                    style={{ borderBottom: '1px solid #F1F5F9', cursor: onGoTab ? 'pointer' : 'default', transition: 'background 0.15s' }}
                    onMouseEnter={e => e.currentTarget.style.background = '#F8FAFC'}
                    onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
                    title="คลิกเพื่อดูรายละเอียดในหน้าประวัติ & บิล"
                  >
                    <td style={{ padding: '10px', fontWeight: 800, color: '#0078D4', whiteSpace: 'nowrap' }}>
                      {serialStr}
                    </td>
                    <td style={{ padding: '10px', color: '#64748B', whiteSpace: 'nowrap' }}>
                      {dt ? `${dt.toLocaleDateString('th-TH', { day: 'numeric', month: 'short' })} ${dt.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' })}` : '-'}
                    </td>
                    <td style={{ padding: '10px 12px', fontWeight: 800, color: '#0F172A' }}>
                      {p.scriptTitle || 'ไม่ระบุสคริปต์'}
                    </td>
                    <td style={{ padding: '10px 8px', color: '#475569' }}>
                      {p.room || '-'}
                    </td>
                    <td style={{ padding: '10px 8px', color: '#475569' }}>
                      {p.dm || '-'}
                    </td>
                    <td style={{ padding: '10px 8px', textAlign: 'center', fontWeight: 700, color: '#0F172A' }}>
                      {p.members?.length || 0} คน
                    </td>
                    <td style={{ padding: '10px', textAlign: 'right', color: '#8B5CF6', fontWeight: 700 }}>
                      <span style={{ background: '#EDE9FE', color: '#6D28D9', padding: '2px 6px', borderRadius: 4 }}>
                        +฿{(p.advanceDeposit || 0).toLocaleString()}
                      </span>
                    </td>
                    <td style={{ padding: '10px', textAlign: 'right', color: '#0078D4', fontWeight: 600 }}>
                      ฿{(p.gameCashier || p.gameTotal || 0).toLocaleString()}
                    </td>
                    <td style={{ padding: '10px', textAlign: 'right', color: p.foodTotal > 0 ? '#10B981' : '#94A3B8', fontWeight: p.foodTotal > 0 ? 700 : 400 }}>
                      ฿{(p.foodRevenue || p.foodTotal || 0).toLocaleString()}
                    </td>
                    <td style={{ padding: '10px', textAlign: 'right', color: p.discountAmount > 0 ? '#E11D48' : '#94A3B8', fontWeight: p.discountAmount > 0 ? 700 : 400 }}>
                      {p.discountAmount > 0 ? `-฿${p.discountAmount.toLocaleString()}` : '-'}
                    </td>
                    <td style={{ padding: '10px', textAlign: 'right', fontWeight: 800, color: '#0F172A' }}>
                      ฿{(p.cashierTotal || p.grandTotal || 0).toLocaleString()}
                    </td>
                    <td style={{ padding: '10px 12px', textAlign: 'right', fontWeight: 900, color: '#0F172A', background: '#F8FAFC', fontSize: 13 }}>
                      ฿{(p.realGrandTotal || (p.grandTotal || 0)).toLocaleString()}
                    </td>
                  </tr>
                )
              })}
              {filteredLedgerPayments.length === 0 && (
                <tr>
                  <td colSpan={12} style={{ padding: 24, textAlign: 'center', color: '#94A3B8' }}>
                    ไม่พบรายการธุรกรรมที่ค้นหา
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* ── REPORT CSV EXPORT MODAL (21-Column Accounting Template) ── */}
      {reportOpen && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(0,0,0,0.55)',
            zIndex: 9000,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 20,
          }}
          onClick={e => e.target === e.currentTarget && setReportOpen(false)}
        >
          <div
            style={{
              background: '#FFFFFF',
              borderRadius: 16,
              padding: '32px 28px',
              width: '100%',
              maxWidth: 440,
              boxShadow: '0 24px 64px rgba(0,0,0,0.22)',
              border: '1px solid #E2E8F0',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 }}>
              <div>
                <h3 style={{ margin: 0, fontSize: 18, fontWeight: 900, color: '#0F172A' }}>
                  <i className={reportType === 'accounting' ? "fas fa-file-excel" : "fas fa-utensils"} style={{ color: reportType === 'accounting' ? '#10B981' : '#F59E0B', marginRight: 10 }} />
                  {reportType === 'accounting' ? 'Export Accounting Report' : 'Export Food & Beverage (F&B)'}
                </h3>
                <p style={{ margin: '4px 0 0', fontSize: 12, color: '#64748B' }}>
                  {reportType === 'accounting'
                    ? 'ดาวน์โหลดไฟล์ CSV 21 คอลัมน์ ตามรูปแบบสมุดบัญชีร้าน (ตรงกับ Google Sheets Template)'
                    : 'ดาวน์โหลดรายงานยอดขายอาหาร เครื่องดื่ม และของทานเล่น'
                  }
                </p>
              </div>
              <button
                type="button"
                onClick={() => setReportOpen(false)}
                style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 18, color: '#94A3B8', padding: 4 }}
              >
                <i className="fas fa-times" />
              </button>
            </div>

            {/* Report Type Toggle: Accounting vs F&B */}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginBottom: 14 }}>
              <button
                type="button"
                onClick={() => setReportType('accounting')}
                style={{
                  padding: '9px 12px',
                  borderRadius: 10,
                  border: reportType === 'accounting' ? '2px solid #0078D4' : '1px solid #E2E8F0',
                  background: reportType === 'accounting' ? '#EFF6FF' : '#FFFFFF',
                  color: reportType === 'accounting' ? '#0078D4' : '#64748B',
                  fontWeight: 800,
                  fontSize: 12,
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 6,
                  transition: 'all 0.15s ease'
                }}
              >
                <i className="fas fa-book-journal-whills" />
                <span>รายงานบัญชี (21 คอลัมน์)</span>
              </button>

              <button
                type="button"
                onClick={() => setReportType('fb')}
                style={{
                  padding: '9px 12px',
                  borderRadius: 10,
                  border: reportType === 'fb' ? '2px solid #10B981' : '1px solid #E2E8F0',
                  background: reportType === 'fb' ? '#ECFDF5' : '#FFFFFF',
                  color: reportType === 'fb' ? '#059669' : '#64748B',
                  fontWeight: 800,
                  fontSize: 12,
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 6,
                  transition: 'all 0.15s ease'
                }}
              >
                <i className="fas fa-burger" />
                <span>รายงานอาหาร (F&B)</span>
              </button>
            </div>

            {/* F&B Sub-mode Toggle (Summary vs Detailed) */}
            {reportType === 'fb' && (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6, marginBottom: 14, background: '#F8FAFC', padding: 4, borderRadius: 10, border: '1px solid #E2E8F0' }}>
                <button
                  type="button"
                  onClick={() => setFbExportMode('summary')}
                  style={{
                    padding: '7px 10px',
                    borderRadius: 7,
                    border: 'none',
                    fontSize: 11.5,
                    fontWeight: 700,
                    cursor: 'pointer',
                    background: fbExportMode === 'summary' ? '#FFFFFF' : 'transparent',
                    color: fbExportMode === 'summary' ? '#0F172A' : '#64748B',
                    boxShadow: fbExportMode === 'summary' ? '0 1px 4px rgba(0,0,0,0.08)' : 'none',
                    transition: 'all 0.15s ease',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 5
                  }}
                >
                  <i className="fas fa-chart-pie" style={{ color: '#10B981' }} />
                  <span>สรุปยอดตามเมนู</span>
                </button>
                <button
                  type="button"
                  onClick={() => setFbExportMode('detailed')}
                  style={{
                    padding: '7px 10px',
                    borderRadius: 7,
                    border: 'none',
                    fontSize: 11.5,
                    fontWeight: 700,
                    cursor: 'pointer',
                    background: fbExportMode === 'detailed' ? '#FFFFFF' : 'transparent',
                    color: fbExportMode === 'detailed' ? '#0F172A' : '#64748B',
                    boxShadow: fbExportMode === 'detailed' ? '0 1px 4px rgba(0,0,0,0.08)' : 'none',
                    transition: 'all 0.15s ease',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 5
                  }}
                >
                  <i className="fas fa-list-ol" style={{ color: '#0078D4' }} />
                  <span>รายการสั่งซื้อละเอียด</span>
                </button>
              </div>
            )}

            {/* Scope Selection */}
            <div style={{ display: 'flex', gap: 6, marginBottom: 16, background: '#F1F5F9', padding: 4, borderRadius: 10 }}>
              <button
                type="button"
                onClick={() => setReportScope('month')}
                style={{
                  flex: 1, padding: '8px 10px', borderRadius: 7, border: 'none', fontSize: 12, fontWeight: 700, cursor: 'pointer',
                  background: reportScope === 'month' ? '#FFFFFF' : 'transparent',
                  color: reportScope === 'month' ? '#0F172A' : '#64748B',
                  boxShadow: reportScope === 'month' ? '0 1px 4px rgba(0,0,0,0.08)' : 'none',
                  transition: 'all 0.15s ease'
                }}
              >
                เลือกรายเดือน
              </button>
              <button
                type="button"
                onClick={() => setReportScope('slicer')}
                style={{
                  flex: 1, padding: '8px 10px', borderRadius: 7, border: 'none', fontSize: 12, fontWeight: 700, cursor: 'pointer',
                  background: reportScope === 'slicer' ? '#FFFFFF' : 'transparent',
                  color: reportScope === 'slicer' ? '#0F172A' : '#64748B',
                  boxShadow: reportScope === 'slicer' ? '0 1px 4px rgba(0,0,0,0.08)' : 'none',
                  transition: 'all 0.15s ease'
                }}
              >
                ตามตัวกรองบนจอ
              </button>
              <button
                type="button"
                onClick={() => setReportScope('all')}
                style={{
                  flex: 1, padding: '8px 10px', borderRadius: 7, border: 'none', fontSize: 12, fontWeight: 700, cursor: 'pointer',
                  background: reportScope === 'all' ? '#FFFFFF' : 'transparent',
                  color: reportScope === 'all' ? '#0F172A' : '#64748B',
                  boxShadow: reportScope === 'all' ? '0 1px 4px rgba(0,0,0,0.08)' : 'none',
                  transition: 'all 0.15s ease'
                }}
              >
                ทั้งหมด
              </button>
            </div>

            {reportScope === 'month' && (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, marginBottom: 20 }}>
                <div>
                  <label style={{ display: 'block', fontSize: 11, fontWeight: 700, color: '#64748B', marginBottom: 6, textTransform: 'uppercase' }}>
                    เดือน
                  </label>
                  <select
                    value={reportMonth}
                    onChange={e => setReportMonth(Number(e.target.value))}
                    style={{ width: '100%', padding: '10px 12px', borderRadius: 8, border: '1px solid #CBD5E1', fontSize: 13, outline: 'none' }}
                  >
                    {MONTHS_TH.map((m, i) => <option key={i} value={i}>{m}</option>)}
                  </select>
                </div>
                <div>
                  <label style={{ display: 'block', fontSize: 11, fontWeight: 700, color: '#64748B', marginBottom: 6, textTransform: 'uppercase' }}>
                    ปี
                  </label>
                  <select
                    value={reportYear}
                    onChange={e => setReportYear(Number(e.target.value))}
                    style={{ width: '100%', padding: '10px 12px', borderRadius: 8, border: '1px solid #CBD5E1', fontSize: 13, outline: 'none' }}
                  >
                    {[nowR.getFullYear() - 1, nowR.getFullYear(), nowR.getFullYear() + 1].map(y => (
                      <option key={y} value={y}>{y}</option>
                    ))}
                  </select>
                </div>
              </div>
            )}

            {reportScope === 'slicer' && (
              <div style={{ background: '#F8FAFC', borderRadius: 10, padding: '12px 14px', marginBottom: 20, border: '1px solid #E2E8F0', fontSize: 12, color: '#475569', lineHeight: 1.6 }}>
                <i className="fas fa-filter" style={{ marginRight: 6, color: '#0078D4' }} />
                จะส่งออกข้อมูลตามช่วงเวลาและห้องที่กรองอยู่บนหน้าจอ ({filteredPayments.length} รายการ)
              </div>
            )}

            {reportScope === 'all' && (
              <div style={{ background: '#F8FAFC', borderRadius: 10, padding: '12px 14px', marginBottom: 20, border: '1px solid #E2E8F0', fontSize: 12, color: '#475569', lineHeight: 1.6 }}>
                <i className="fas fa-database" style={{ marginRight: 6, color: '#10B981' }} />
                จะส่งออกประวัติการชำระเงินทั้งหมดในระบบ
              </div>
            )}

            <div style={{ background: '#F8FAFC', borderRadius: 10, padding: '12px 14px', marginBottom: 20, border: '1px solid #E2E8F0', fontSize: 11.5, color: '#64748B', lineHeight: 1.6 }}>
              <i className="fas fa-info-circle" style={{ marginRight: 6, color: reportType === 'accounting' ? '#0078D4' : '#10B981' }} />
              {reportType === 'accounting' && (
                <span>รูปแบบ 21 คอลัมน์: #, DATE, TIME, DM, NPC, ROOM, GAMES, จำนวนผู้เล่น, มัดจำรอบแรก, เก็บหน้าแคชเชียร์, ส่วนลดหน้าแคชเชียร์, ส่วนลดเล่นฟรี, ชื่อ, ส่วนลด, โปรโมชัน, ชื่อโปรโมชัน, ส่วนลด, ส่วนลด Voucher, โค้ด Voucher, ส่วนลด, รวมเงินได้</span>
              )}
              {reportType === 'fb' && fbExportMode === 'summary' && (
                <span>รูปแบบสรุปตามเมนู: อันดับ, ชื่อเมนู, ราคาต่อหน่วย, จำนวนที่ขายได้, ยอดขายรวม, สัดส่วนยอด F&B (%) พร้อมแถวรวมยอดทั้งหมด</span>
              )}
              {reportType === 'fb' && fbExportMode === 'detailed' && (
                <span>รูปแบบละเอียด: วันที่, เวลา, ห้อง, เกม, DM, ชื่อเมนู, ท็อปปิ้ง / Addons, จำนวน, ราคาต่อหน่วย, ยอดรวม, สั่งโดย, โน้ต</span>
              )}
            </div>

            <button
              type="button"
              onClick={generateReport}
              disabled={reportLoading}
              style={{
                width: '100%',
                padding: '13px',
                borderRadius: 10,
                background: reportType === 'accounting'
                  ? 'linear-gradient(135deg, #0078D4 0%, #0284C7 100%)'
                  : 'linear-gradient(135deg, #10B981 0%, #059669 100%)',
                color: '#FFFFFF',
                border: 'none',
                cursor: reportLoading ? 'not-allowed' : 'pointer',
                fontSize: 14,
                fontWeight: 800,
                opacity: reportLoading ? 0.7 : 1,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
              }}
            >
              {reportLoading ? (
                <>
                  <i className="fas fa-spinner fa-spin" />
                  <span>กำลังสร้างรายงาน...</span>
                </>
              ) : (
                <>
                  <i className="fas fa-download" />
                  <span>
                    {reportType === 'accounting' ? (
                      reportScope === 'month'
                        ? `ดาวน์โหลดรายงานบัญชี ${MONTHS_TH[reportMonth]} ${reportYear}`
                        : reportScope === 'slicer'
                          ? `ดาวน์โหลดรายงานบัญชีตามตัวกรอง (${filteredPayments.length} รายการ)`
                          : 'ดาวน์โหลดรายงานบัญชีทั้งหมด'
                    ) : fbExportMode === 'summary' ? (
                      reportScope === 'month'
                        ? `ดาวน์โหลดสรุป F&B ${MONTHS_TH[reportMonth]} ${reportYear}`
                        : reportScope === 'slicer'
                          ? `ดาวน์โหลดสรุป F&B ตามตัวกรอง`
                          : 'ดาวน์โหลดสรุป F&B ทั้งหมด'
                    ) : (
                      reportScope === 'month'
                        ? `ดาวน์โหลดรายการละเอียด F&B ${MONTHS_TH[reportMonth]} ${reportYear}`
                        : reportScope === 'slicer'
                          ? `ดาวน์โหลดรายการละเอียด F&B ตามตัวกรอง`
                          : 'ดาวน์โหลดรายการละเอียด F&B ทั้งหมด'
                    )}
                  </span>
                </>
              )}
            </button>
          </div>
        </div>
      )}

    </div>
  )
}

// ─── Scripts Tab ──────────────────────────────────────────────────────────────
const matchPlayersCount = (playersStr, filterVal) => {
  if (filterVal === 'ALL') return true
  if (!playersStr) return false
  const s = String(playersStr).trim()
  if (filterVal === '9+') {
    const nums = s.match(/\d+/g)?.map(Number) || []
    return nums.some(n => n >= 9)
  }
  const target = parseInt(filterVal, 10)
  if (isNaN(target)) return true
  const parts = s.split(/[\-\s]+/).map(x => parseInt(x.trim(), 10)).filter(n => !isNaN(n))
  if (parts.length === 1) return parts[0] === target
  if (parts.length >= 2) return target >= parts[0] && target <= parts[1]
  return s.includes(String(target))
}

const getDiffBadgeStyle = (diff) => {
  const d = (diff || '').toLowerCase()
  if (d.includes('beginner') || d.includes('ง่าย')) {
    return { background: 'rgba(34,197,94,0.1)', color: '#16a34a', border: '1px solid rgba(34,197,94,0.25)' }
  }
  if (d.includes('normal') || d.includes('ปานกลาง')) {
    return { background: 'rgba(59,130,246,0.1)', color: '#2563eb', border: '1px solid rgba(59,130,246,0.25)' }
  }
  if (d.includes('hard') || d.includes('ยาก')) {
    return { background: 'rgba(245,158,11,0.12)', color: '#b45309', border: '1px solid rgba(245,158,11,0.3)' }
  }
  if (d.includes('expert') || d.includes('เซียน')) {
    return { background: 'rgba(239,68,68,0.12)', color: 'var(--crimson-500)', border: '1px solid rgba(239,68,68,0.3)' }
  }
  return { background: 'var(--surface-elevated)', color: 'var(--text-secondary)', border: '1px solid var(--border-default)' }
}


export const getMissingScriptFields = (g) => {
  if (!g) return []
  try {
    const missing = []
    if (!String(g.title || '').trim()) missing.push('ชื่อเกม')
    if (!g.image && !g.coverUrl) missing.push('รูปปก')
    if (!String(g.players || '').trim()) missing.push('จำนวนคน')
    if (!String(g.time || '').trim()) missing.push('ระยะเวลา')
    if (!(Number(g.payPrice || 0) > 0 || Number(g.price || 0) > 0 || Number(g.fullPrice || 0) > 0)) missing.push('ราคา')
    if (!String(g.difficulty || '').trim()) missing.push('ความยาก')
    if (!String(g.synopsis || g.description || '').trim()) missing.push('เรื่องย่อ')
    if (!String(g.mainRoom || '').trim() && (!Array.isArray(g.rooms) || g.rooms.length === 0)) missing.push('ห้องเล่น')
    if (!Array.isArray(g.characters) || g.characters.length === 0 || !g.characters.some(c => c && String(c.name || '').trim())) {
      missing.push('ตัวละคร')
    }
    if (!Array.isArray(g.tags) || g.tags.length === 0) missing.push('แท็กแนวเกม')
    return missing
  } catch (err) {
    console.warn('getMissingScriptFields error:', err)
    return []
  }
}

function ScriptsTab({ allGames = [], showToast, openModal, openEdit }) {
  const [search, setSearch] = useState('')
  const [difficultyFilter, setDifficultyFilter] = useState('ALL')
  const [playerFilter, setPlayerFilter] = useState('ALL')
  const [tagFilter, setTagFilter] = useState('ALL')
  const [sortBy, setSortBy] = useState('default')
  const [incompleteFilter, setIncompleteFilter] = useState(false)

  const handleDelete = async (id, title) => {
    if (!confirm(`ลบ "${title}" ออกจากระบบ?`)) return
    try {
      await deleteDoc(doc(db, 'scripts', id))
      showToast('ลบสำเร็จ')
    } catch { showToast('ลบล้มเหลว', 'error') }
  }

  const handleEdit = async (id) => {
    try {
      const snap = await getDoc(doc(db, 'scripts', id))
      if (snap.exists()) openEdit({ id: snap.id, ...snap.data() })
    } catch { showToast('โหลดข้อมูลล้มเหลว', 'error') }
  }

  // Collect unique tags
  const allTags = useMemo(() => {
    const set = new Set()
    allGames.forEach(g => {
      if (Array.isArray(g.tags)) {
        g.tags.forEach(t => { if (t?.trim()) set.add(t.trim()) })
      }
    })
    return Array.from(set).sort()
  }, [allGames])

  // Filter games
  const filteredGames = useMemo(() => {
    const q = search.trim().toLowerCase()
    return allGames.filter(g => {
      if (q) {
        const matchTitle = (g.title || '').toLowerCase().includes(q)
        const matchPlayers = String(g.players || '').toLowerCase().includes(q)
        const matchDiff = (g.difficulty || '').toLowerCase().includes(q)
        const matchPrice = String(g.price || g.payPrice || '').includes(q)
        const matchTime = (g.time || '').toLowerCase().includes(q)
        const matchSynopsis = (g.synopsis || '').toLowerCase().includes(q)
        const matchTags = Array.isArray(g.tags) && g.tags.some(t => t.toLowerCase().includes(q))
        const matchRooms = (Array.isArray(g.selectedRooms) && g.selectedRooms.some(r => r.toLowerCase().includes(q))) ||
          (g.mainRoom && g.mainRoom.toLowerCase().includes(q))
        if (!matchTitle && !matchPlayers && !matchDiff && !matchPrice && !matchTime && !matchSynopsis && !matchTags && !matchRooms) {
          return false
        }
      }
      if (difficultyFilter !== 'ALL') {
        if ((g.difficulty || '').toLowerCase() !== difficultyFilter.toLowerCase()) return false
      }
      if (playerFilter !== 'ALL') {
        if (!matchPlayersCount(g.players, playerFilter)) return false
      }
      if (tagFilter !== 'ALL') {
        if (!Array.isArray(g.tags) || !g.tags.includes(tagFilter)) return false
      }
      return true
    })
  }, [allGames, search, difficultyFilter, playerFilter, tagFilter])

  // Sort games
  const sortedGames = useMemo(() => {
    return [...filteredGames].sort((a, b) => {
      if (sortBy === 'name_asc') return (a.title || '').localeCompare(b.title || '', 'th')
      if (sortBy === 'name_desc') return (b.title || '').localeCompare(a.title || '', 'th')
      if (sortBy === 'price_asc') {
        const pa = Number(a.payPrice || a.price || 0)
        const pb = Number(b.payPrice || b.price || 0)
        return pa - pb
      }
      if (sortBy === 'price_desc') {
        const pa = Number(a.payPrice || a.price || 0)
        const pb = Number(b.payPrice || b.price || 0)
        return pb - pa
      }
      if (sortBy === 'players_asc') {
        const pa = parseInt(a.players || '0', 10) || 0
        const pb = parseInt(b.players || '0', 10) || 0
        return pa - pb
      }
      if (sortBy === 'players_desc') {
        const pa = parseInt(a.players || '0', 10) || 0
        const pb = parseInt(b.players || '0', 10) || 0
        return pb - pa
      }
      return 0
    })
  }, [filteredGames, sortBy])

  const hasActiveFilters = search || difficultyFilter !== 'ALL' || playerFilter !== 'ALL' || tagFilter !== 'ALL' || sortBy !== 'default' || incompleteFilter

  const handleResetFilters = () => {
    setSearch('')
    setDifficultyFilter('ALL')
    setPlayerFilter('ALL')
    setTagFilter('ALL')
    setSortBy('default')
    setIncompleteFilter(false)
  }

  return (
    <div className="adm-card">
      <div className="adm-card-header" style={{ flexWrap: 'wrap', gap: 10 }}>
        <div className="adm-card-title">
          <i className="fas fa-scroll" style={{ color: 'var(--crimson-500)' }} /> สคริปต์ ({allGames.length})
        </div>
        <button className="adm-btn-red" onClick={openModal}>
          <i className="fas fa-plus" /> เพิ่มใหม่
        </button>
      </div>

      {/* ── Search & Filter Controls Bar ── */}
      <div style={{ padding: '0 0 12px', display: 'flex', flexDirection: 'column', gap: 10 }}>
        {/* Row 1: Search + Dropdown filters */}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
          {/* Search box */}
          <div style={{ position: 'relative', flex: '1 1 240px', minWidth: 200 }}>
            <i className="fas fa-search" style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-tertiary)', fontSize: 13 }} />
            <input
              type="text"
              className="adm-input"
              placeholder="ค้นหาชื่อสคริปต์, จำนวนคน, แท็ก, ราคา..."
              value={search}
              onChange={e => setSearch(e.target.value)}
              style={{ paddingLeft: 34, paddingRight: search ? 32 : 12, width: '100%', boxSizing: 'border-box', height: 38 }}
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch('')}
                title="ล้างข้อความค้นหา"
                style={{ position: 'absolute', right: 8, top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', color: 'var(--text-tertiary)', cursor: 'pointer', padding: 4 }}
              >
                <i className="fas fa-times" />
              </button>
            )}
          </div>

          {/* Difficulty Dropdown */}
          <select
            className="adm-input"
            style={{ width: 'auto', minWidth: 140, height: 38, fontSize: 13, cursor: 'pointer' }}
            value={difficultyFilter}
            onChange={e => setDifficultyFilter(e.target.value)}
          >
            <option value="ALL">ทุกความยาก</option>
            <option value="Beginner">Beginner</option>
            <option value="Normal">Normal</option>
            <option value="Hard">Hard</option>
            <option value="Expert">Expert</option>
          </select>

          {/* Player Count Dropdown */}
          <select
            className="adm-input"
            style={{ width: 'auto', minWidth: 130, height: 38, fontSize: 13, cursor: 'pointer' }}
            value={playerFilter}
            onChange={e => setPlayerFilter(e.target.value)}
          >
            <option value="ALL">ทุกจำนวนคน</option>
            <option value="2">2 คน</option>
            <option value="4">4 คน</option>
            <option value="5">5 คน</option>
            <option value="6">6 คน</option>
            <option value="7">7 คน</option>
            <option value="8">8 คน</option>
            <option value="9+">9+ คนขึ้นไป</option>
          </select>

          {/* Tag Dropdown */}
          {allTags.length > 0 && (
            <select
              className="adm-input"
              style={{ width: 'auto', minWidth: 130, height: 38, fontSize: 13, cursor: 'pointer' }}
              value={tagFilter}
              onChange={e => setTagFilter(e.target.value)}
            >
              <option value="ALL">ทุกแนวเกม ({allTags.length})</option>
              {allTags.map(t => (
                <option key={t} value={t}>{t}</option>
              ))}
            </select>
          )}

          {/* Sort Dropdown */}
          <select
            className="adm-input"
            style={{ width: 'auto', minWidth: 140, height: 38, fontSize: 13, cursor: 'pointer' }}
            value={sortBy}
            onChange={e => setSortBy(e.target.value)}
          >
            <option value="default">เรียง: ค่าเริ่มต้น</option>
            <option value="name_asc">ชื่อ (A-Z / ก-ฮ)</option>
            <option value="name_desc">ชื่อ (Z-A / ฮ-ก)</option>
            <option value="price_asc">ราคา (น้อย ไป มาก)</option>
            <option value="price_desc">ราคา (มาก ไป น้อย)</option>
            <option value="players_asc">จำนวนคน (น้อย ไป มาก)</option>
            <option value="players_desc">จำนวนคน (มาก ไป น้อย)</option>
          </select>
        </div>

        {/* Row 2: Quick filter pills & Result stats */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, padding: '8px 12px', background: 'var(--surface-page)', borderRadius: 10, border: '1px solid var(--border-default)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-tertiary)', textTransform: 'uppercase' }}>ทางลัด:</span>
            {['ALL', 'Beginner', 'Normal', 'Hard', 'Expert'].map(d => {
              const isSel = difficultyFilter === d
              return (
                <button
                  key={d}
                  type="button"
                  onClick={() => setDifficultyFilter(d)}
                  style={{
                    padding: '3px 10px',
                    borderRadius: 16,
                    fontSize: 11,
                    fontWeight: isSel ? 800 : 600,
                    cursor: 'pointer',
                    border: isSel ? '1px solid var(--crimson-500)' : '1px solid var(--border-default)',
                    background: isSel ? 'var(--crimson-500)' : 'var(--surface-elevated)',
                    color: isSel ? '#ffffff' : 'var(--text-secondary)',
                    transition: 'all 0.15s ease',
                  }}
                >
                  {d === 'ALL' ? 'ทั้งหมด' : d}
                </button>
              )
            })}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{ fontSize: 12, color: 'var(--text-secondary)', fontWeight: 700 }}>
              แสดง <strong style={{ color: 'var(--crimson-500)' }}>{sortedGames.length}</strong> จาก {allGames.length} สคริปต์
            </span>
            {hasActiveFilters && (
              <button
                type="button"
                onClick={handleResetFilters}
                style={{
                  background: 'none',
                  border: 'none',
                  color: 'var(--crimson-500)',
                  fontSize: 11,
                  fontWeight: 800,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  padding: 0,
                }}
              >
                <i className="fas fa-undo" /> ล้างตัวกรอง
              </button>
            )}
          </div>
        </div>
      </div>

      {/* ── Scripts List ── */}
      <div className="adm-scripts-list">
        {sortedGames.length === 0 ? (
          <div className="adm-empty" style={{ padding: '36px 0', textAlign: 'center' }}>
            <i className="fas fa-search" style={{ fontSize: 28, opacity: 0.3, marginBottom: 8, display: 'block' }} />
            <div>{allGames.length === 0 ? 'ยังไม่มีสคริปต์ในระบบ' : `ไม่พบสคริปต์ที่ตรงกับเงื่อนไขการค้นหา ${search ? `"${search}"` : ''}`}</div>
            {hasActiveFilters && (
              <button
                type="button"
                className="adm-btn-outline"
                style={{ marginTop: 12, padding: '6px 14px', fontSize: 12 }}
                onClick={handleResetFilters}
              >
                <i className="fas fa-undo" style={{ marginRight: 6 }} /> ล้างตัวกรองทั้งหมด
              </button>
            )}
          </div>
        ) : (
          sortedGames.map(g => {
            const missingFields = getMissingScriptFields(g)
            const isIncomplete = missingFields.length > 0
            return (
              <div
                key={g.id}
                className="adm-script-row"
                style={isIncomplete ? {
                  borderLeft: '4px solid #ef4444',
                  background: 'rgba(254, 242, 242, 0.35)',
                  position: 'relative'
                } : {}}
              >
                <div className="adm-script-img" style={{ position: 'relative' }}>
                  {g.image || g.coverUrl ? (
                    <img src={convertImageUrl(g.image || g.coverUrl, 200)} alt="" loading="lazy" decoding="async" />
                  ) : (
                    <i className="fas fa-scroll" style={{ color: '#888' }} />
                  )}
                  {isIncomplete && (
                    <span
                      title={`ข้อมูลยังไม่ครบ: ขาด ${missingFields.join(', ')}`}
                      style={{
                        position: 'absolute',
                        top: -4,
                        right: -4,
                        width: 10,
                        height: 10,
                        borderRadius: '50%',
                        background: '#ef4444',
                        border: '2px solid #ffffff',
                        boxShadow: '0 0 6px #ef4444',
                        zIndex: 2,
                      }}
                    />
                  )}
                </div>
                <div className="adm-list-info">
                  <div className="adm-list-name" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span style={{ fontWeight: 800, color: '#0f172a' }}>{g.title || 'ไม่มีชื่อ'}</span>
                    {isIncomplete && (
                      <span
                        style={{
                          fontSize: 10.5,
                          fontWeight: 800,
                          padding: '1px 8px',
                          borderRadius: 12,
                          background: 'rgba(239, 68, 68, 0.12)',
                          color: '#dc2626',
                          border: '1px solid rgba(239, 68, 68, 0.32)',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 4,
                        }}
                        title={`ข้อมูลยังไม่ครบ: ขาด ${missingFields.join(', ')}`}
                      >
                        <i className="fas fa-exclamation-triangle" style={{ fontSize: 9.5 }} />
                        <span>ข้อมูลไม่ครบ ({missingFields.length})</span>
                      </span>
                    )}
                    {g.difficulty && (
                      <span style={{
                        fontSize: 10,
                        fontWeight: 800,
                        padding: '1px 7px',
                        borderRadius: 12,
                        ...getDiffBadgeStyle(g.difficulty)
                      }}>
                        {g.difficulty}
                      </span>
                    )}
                    {Array.isArray(g.tags) && g.tags.slice(0, 2).map((tg, tIdx) => (
                      <span key={tIdx} style={{ fontSize: 10, color: 'var(--text-tertiary)', background: 'var(--surface-page)', padding: '1px 6px', borderRadius: 6, border: '1px solid var(--border-default)' }}>
                        #{tg}
                      </span>
                    ))}
                  </div>
                  <div className="adm-list-sub">
                    <span><i className="fas fa-users" style={{ marginRight: 4, fontSize: 10 }} />{g.players || '-'} คน</span>
                    <span> · </span>
                    <span><i className="fas fa-clock" style={{ marginRight: 4, fontSize: 10 }} />{g.time || '-'}</span>
                    <span> · </span>
                    <span style={{ fontWeight: 800, color: 'var(--crimson-500)' }}>฿{(g.payPrice || g.price || 0).toLocaleString()}</span>
                    {g.mainRoom && (
                      <>
                        <span> · </span>
                        <span style={{ color: 'var(--text-tertiary)' }}><i className="fas fa-door-open" style={{ marginRight: 3, fontSize: 10 }} />{g.mainRoom}</span>
                      </>
                    )}
                  </div>
                  {isIncomplete && (
                    <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap', fontSize: 11 }}>
                      <span style={{ color: '#dc2626', fontWeight: 800, display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                        <i className="fas fa-circle-info" style={{ fontSize: 10 }} />
                        ยังขาด:
                      </span>
                      {missingFields.map((field, fIdx) => (
                        <span
                          key={fIdx}
                          style={{
                            background: '#fef2f2',
                            border: '1px solid #fecaca',
                            padding: '1px 7px',
                            borderRadius: 5,
                            fontSize: 10.5,
                            fontWeight: 700,
                            color: '#b91c1c',
                          }}
                        >
                          {field}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
                <div className="adm-row-actions">
                  <button className="adm-icon-btn adm-edit" onClick={() => handleEdit(g.id)} title="แก้ไขสคริปต์"><i className="fas fa-edit" /></button>
                  <button className="adm-icon-btn adm-del" onClick={() => handleDelete(g.id, g.title || '')} title="ลบสคริปต์"><i className="fas fa-trash" /></button>
                </div>
              </div>
            )
          })
        )}
      </div>
    </div>
  )
}

// ─── Edit Member Modal ────────────────────────────────────────────────────────
const getMemberAchievements = (m) =>
  Array.isArray(m.achievements) ? m.achievements
  : m.achievement && m.achievement !== 'none' ? [m.achievement]
  : []

function MemberField({ label, value, onChange, placeholder, type = 'text', icon }) {
  return (
    <div className="adm-mem-field">
      <label className="adm-mem-label">{label}</label>
      <div className="adm-mem-input-wrap">
        {icon && <i className={`fas ${icon} adm-mem-input-icon`} />}
        <input
          className={`adm-mem-input ${icon ? 'with-icon' : ''}`}
          type={type}
          value={value}
          placeholder={placeholder}
          onChange={e => onChange(e.target.value)}
        />
      </div>
    </div>
  )
}

function EditMemberModal({ member, onClose, showToast }) {
  const [activeTab, setActiveTab] = useState('info') // 'info' | 'achievements'
  const [rarityFilter, setRarityFilter] = useState('ALL')
  const [form, setForm] = useState({
    nickname:    member.nickname   || '',
    firstname:   member.firstname  || '',
    lastname:    member.lastname   || '',
    email:       member.email      || '',
    tel_no:      member.tel_no     || '',
    role:        member.role       || 'member',
    position:    member.position   || '',
    pictureUrl:  member.pictureUrl || '',
    achievements: getMemberAchievements(member),
  })
  const [saving, setSaving] = useState(false)

  // Close on Escape key
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [onClose])

  const set = (key, val) => setForm(f => ({ ...f, [key]: val }))

  const toggleAchievement = (id) => {
    setForm(f => ({
      ...f,
      achievements: f.achievements.includes(id)
        ? f.achievements.filter(a => a !== id)
        : [...f.achievements, id],
    }))
  }

  const selectAllAchievements = () => {
    const all = Object.keys(ACHIEVEMENTS)
    setForm(f => ({ ...f, achievements: all }))
  }

  const clearAchievements = () => {
    setForm(f => ({ ...f, achievements: [] }))
  }

  const save = async () => {
    setSaving(true)
    try {
      await updateDoc(doc(db, 'members', member.id), {
        nickname:     form.nickname.trim(),
        firstname:    form.firstname.trim(),
        lastname:     form.lastname.trim(),
        email:        form.email.trim(),
        tel_no:       form.tel_no.trim(),
        role:         form.role,
        position:     form.position.trim(),
        pictureUrl:   form.pictureUrl.trim(),
        achievements: form.achievements,
        achievement:  form.achievements.length > 0 ? form.achievements[0] : null,
        updatedAt:    serverTimestamp(),
      })
      showToast('บันทึกข้อมูลสำเร็จ')
      onClose()
    } catch (e) {
      showToast('บันทึกล้มเหลว: ' + e.message, 'error')
    } finally {
      setSaving(false)
    }
  }

  const name = form.nickname || `${form.firstname || ''} ${form.lastname || ''}`.trim() || member.nickname || 'ไม่มีชื่อ'
  const totalAchievements = Object.keys(ACHIEVEMENTS).length

  const visibleRarities = useMemo(() => {
    if (rarityFilter === 'ALL') return ACHIEVEMENTS_BY_RARITY
    return ACHIEVEMENTS_BY_RARITY.filter(r => r.rarity.id === rarityFilter)
  }, [rarityFilter])

  return (
    <div className="adm-mem-backdrop" onClick={e => e.target === e.currentTarget && onClose()}>
      <div className="adm-mem-modal">
        <style>{`
          .adm-mem-backdrop {
            position: fixed;
            inset: 0;
            z-index: 3100;
            background: rgba(15, 23, 42, 0.65);
            backdrop-filter: blur(8px);
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 16px;
            animation: scFadeIn 0.2s ease-out;
          }
          .adm-mem-modal {
            background: #ffffff;
            color: #0f172a;
            border: 1px solid rgba(0, 0, 0, 0.1);
            border-radius: 20px;
            width: 100%;
            max-width: 780px;
            max-height: 90vh;
            display: flex;
            flex-direction: column;
            overflow: hidden;
            box-shadow: 0 25px 60px -15px rgba(0, 0, 0, 0.25);
            animation: scSlideUp 0.25s cubic-bezier(0.16, 1, 0.3, 1);
            font-family: 'Google Sans', 'Sarabun', sans-serif;
          }
          .adm-mem-header {
            padding: 18px 24px 14px;
            background: #ffffff;
            border-bottom: 1px solid #e5e7eb;
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 16px;
            flex-shrink: 0;
          }
          .adm-mem-title-box {
            display: flex;
            align-items: center;
            gap: 14px;
            min-width: 0;
          }
          .adm-mem-avatar {
            width: 48px;
            height: 48px;
            border-radius: 50%;
            background: #f1f5f9;
            border: 2px solid #e2e8f0;
            overflow: hidden;
            display: flex;
            align-items: center;
            justify-content: center;
            font-weight: 800;
            font-size: 18px;
            color: #64748b;
            flex-shrink: 0;
          }
          .adm-mem-avatar img {
            width: 100%;
            height: 100%;
            object-fit: cover;
          }
          .adm-mem-name {
            font-size: 17px;
            font-weight: 800;
            color: #0f172a;
            display: flex;
            align-items: center;
            gap: 8px;
          }
          .adm-mem-role-badge {
            font-size: 10.5px;
            font-weight: 800;
            text-transform: uppercase;
            padding: 2px 8px;
            border-radius: 999px;
            letter-spacing: 0.04em;
          }
          .adm-mem-role-badge.admin {
            background: #fef2f2;
            color: #dc2626;
            border: 1px solid #fecaca;
          }
          .adm-mem-role-badge.member {
            background: #f0f9ff;
            color: #0284c7;
            border: 1px solid #bae6fd;
          }
          .adm-mem-subtitle {
            font-size: 12px;
            color: #64748b;
            margin-top: 2px;
          }
          .adm-mem-close-btn {
            width: 36px;
            height: 36px;
            border-radius: 50%;
            background: #f1f5f9;
            border: 1px solid #e2e8f0;
            color: #64748b;
            display: flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            font-size: 14px;
            transition: all 0.15s;
          }
          .adm-mem-close-btn:hover {
            background: #fee2e2;
            border-color: #fca5a5;
            color: #dc2626;
            transform: rotate(90deg);
          }
          .adm-mem-tab-bar {
            background: #f8fafc;
            border-bottom: 1px solid #e2e8f0;
            display: flex;
            padding: 4px 16px;
            gap: 6px;
            flex-shrink: 0;
          }
          .adm-mem-tab-btn {
            background: transparent;
            border: 1px solid transparent;
            color: #64748b;
            font-size: 13px;
            font-weight: 700;
            font-family: inherit;
            padding: 9px 16px;
            border-radius: 10px;
            cursor: pointer;
            display: flex;
            align-items: center;
            gap: 8px;
            transition: all 0.15s;
          }
          .adm-mem-tab-btn:hover {
            color: #0f172a;
            background: rgba(0, 0, 0, 0.04);
          }
          .adm-mem-tab-btn.active {
            color: #b91c1c;
            background: #ffffff;
            border-color: #e2e8f0;
            box-shadow: 0 1px 3px rgba(0, 0, 0, 0.06);
          }
          .adm-mem-tab-btn.active i {
            color: #dc2626;
          }
          .adm-mem-tab-count {
            background: #e2e8f0;
            color: #475569;
            font-size: 10.5px;
            font-weight: 800;
            padding: 2px 7px;
            border-radius: 999px;
          }
          .adm-mem-tab-btn.active .adm-mem-tab-count {
            background: var(--crimson-500);
            color: #ffffff;
          }
          .adm-mem-body {
            flex: 1;
            overflow-y: auto;
            padding: 22px 24px;
            background: #f8fafc;
            display: flex;
            flex-direction: column;
            gap: 18px;
          }
          .adm-mem-card {
            background: #ffffff;
            border: 1px solid #e2e8f0;
            border-radius: 14px;
            padding: 18px;
            box-shadow: 0 1px 3px rgba(0, 0, 0, 0.04);
          }
          .adm-mem-card-title {
            font-size: 13px;
            font-weight: 800;
            text-transform: uppercase;
            letter-spacing: 0.06em;
            color: #334155;
            margin-bottom: 14px;
            display: flex;
            align-items: center;
            gap: 8px;
          }
          .adm-mem-card-title i {
            color: #dc2626;
          }
          .adm-mem-grid-2 {
            display: grid;
            grid-template-columns: 1fr 1fr;
            gap: 14px;
          }
          @media (max-width: 640px) {
            .adm-mem-grid-2 { grid-template-columns: 1fr; }
          }
          .adm-mem-field {
            display: flex;
            flex-direction: column;
            gap: 6px;
            margin-bottom: 12px;
          }
          .adm-mem-field:last-child {
            margin-bottom: 0;
          }
          .adm-mem-label {
            font-size: 12px;
            font-weight: 700;
            color: #0f172a;
          }
          .adm-mem-input-wrap {
            position: relative;
            display: flex;
            align-items: center;
          }
          .adm-mem-input-icon {
            position: absolute;
            left: 12px;
            color: #94a3b8;
            font-size: 13px;
            pointer-events: none;
          }
          .adm-mem-input {
            width: 100%;
            background: #ffffff;
            border: 1.5px solid #cbd5e1;
            color: #0f172a;
            font-family: inherit;
            font-size: 13.5px;
            font-weight: 500;
            padding: 9px 12px;
            border-radius: 9px;
            outline: none;
            transition: all 0.15s;
          }
          .adm-mem-input::placeholder {
            color: #94a3b8;
          }
          .adm-mem-input.with-icon {
            padding-left: 36px;
          }
          .adm-mem-input:focus {
            border-color: #dc2626;
            box-shadow: 0 0 0 3px rgba(220, 38, 38, 0.12);
          }
          .adm-mem-select {
            width: 100%;
            background: #ffffff;
            border: 1.5px solid #cbd5e1;
            color: #0f172a;
            font-family: inherit;
            font-size: 13.5px;
            font-weight: 600;
            padding: 9px 12px;
            border-radius: 9px;
            outline: none;
            cursor: pointer;
          }
          .adm-mem-select:focus {
            border-color: #dc2626;
            box-shadow: 0 0 0 3px rgba(220, 38, 38, 0.12);
          }
          .adm-mem-chip {
            background: #f1f5f9;
            border: 1px solid #e2e8f0;
            color: #475569;
            font-size: 11px;
            font-weight: 700;
            padding: 3px 9px;
            border-radius: 6px;
            cursor: pointer;
            transition: all 0.15s;
          }
          .adm-mem-chip:hover {
            background: #fee2e2;
            border-color: #fca5a5;
            color: #b91c1c;
          }
          .adm-mem-chip.active {
            background: #dc2626;
            border-color: #dc2626;
            color: #ffffff;
          }
          .adm-mem-ach-grid {
            display: grid;
            grid-template-columns: repeat(2, 1fr);
            gap: 10px;
          }
          @media (max-width: 640px) {
            .adm-mem-ach-grid { grid-template-columns: 1fr; }
          }
          .adm-mem-ach-card {
            position: relative;
            display: flex;
            align-items: flex-start;
            gap: 10px;
            padding: 10px 12px;
            border-radius: 10px;
            border: 1.5px solid #e2e8f0;
            background: #ffffff;
            cursor: pointer;
            transition: all 0.15s;
            text-align: left;
            width: 100%;
          }
          .adm-mem-ach-card:hover {
            border-color: #cbd5e1;
            box-shadow: 0 2px 8px rgba(0, 0, 0, 0.05);
          }
          .adm-mem-ach-card.on {
            border-color: var(--abr);
            background: var(--ab);
          }
          .adm-mem-ach-icon {
            width: 36px;
            height: 36px;
            border-radius: 50%;
            flex-shrink: 0;
            display: flex;
            align-items: center;
            justify-content: center;
            background: var(--ab, #f1f5f9);
            color: var(--ac, #64748b);
            font-size: 15px;
          }
          .adm-mem-ach-card.on .adm-mem-ach-icon {
            background: var(--ac);
            color: #ffffff;
          }
          .adm-mem-ach-body {
            flex: 1;
            min-width: 0;
          }
          .adm-mem-ach-name {
            font-size: 12.5px;
            font-weight: 800;
            color: #0f172a;
            line-height: 1.3;
          }
          .adm-mem-ach-card.on .adm-mem-ach-name {
            color: var(--ac);
          }
          .adm-mem-ach-th {
            font-size: 11px;
            font-weight: 600;
            color: #64748b;
          }
          .adm-mem-ach-desc {
            font-size: 10px;
            color: #64748b;
            margin-top: 3px;
            line-height: 1.4;
          }
          .adm-mem-ach-check {
            position: absolute;
            top: 8px;
            right: 8px;
            width: 18px;
            height: 18px;
            border-radius: 50%;
            display: flex;
            align-items: center;
            justify-content: center;
            background: var(--ac);
            color: #ffffff;
            font-size: 9px;
          }
          .adm-mem-footer {
            padding: 14px 24px;
            background: #ffffff;
            border-top: 1px solid #e5e7eb;
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 12px;
            flex-shrink: 0;
          }
        `}</style>

        {/* ── HEADER ── */}
        <div className="adm-mem-header">
          <div className="adm-mem-title-box">
            <div className="adm-mem-avatar">
              {form.pictureUrl ? (
                <img src={form.pictureUrl} alt="" onError={e => e.currentTarget.style.display = 'none'} />
              ) : (
                <span>{name[0]}</span>
              )}
            </div>
            <div>
              <div className="adm-mem-name">
                {name}
                <span className={`adm-mem-role-badge ${form.role}`}>
                  {form.role.toUpperCase()}
                </span>
              </div>
              <div className="adm-mem-subtitle">
                ID: {member.id?.slice(0, 8)} · {form.email || 'ไม่มีอีเมล'}
              </div>
            </div>
          </div>
          <button className="adm-mem-close-btn" onClick={onClose} title="ปิดหน้าต่าง (Esc)">
            <i className="fas fa-times" />
          </button>
        </div>

        {/* ── TAB BAR ── */}
        <div className="adm-mem-tab-bar">
          <button
            type="button"
            className={`adm-mem-tab-btn ${activeTab === 'info' ? 'active' : ''}`}
            onClick={() => setActiveTab('info')}
          >
            <i className="fas fa-user" /> ข้อมูลทั่วไป
          </button>
          <button
            type="button"
            className={`adm-mem-tab-btn ${activeTab === 'achievements' ? 'active' : ''}`}
            onClick={() => setActiveTab('achievements')}
          >
            <i className="fas fa-trophy" /> ความสำเร็จ
            <span className="adm-mem-tab-count">{form.achievements.length}</span>
          </button>
        </div>

        {/* ── BODY ── */}
        <div className="adm-mem-body">

          {/* ═════════ TAB 1: PROFILE INFO ═════════ */}
          {activeTab === 'info' && (
            <>
              {/* Account & Role */}
              <div className="adm-mem-card">
                <div className="adm-mem-card-title">
                  <i className="fas fa-id-badge" /> บัญชีและบทบาท
                </div>
                <div className="adm-mem-grid-2">
                  <MemberField
                    label="ชื่อเล่น / Display Name"
                    value={form.nickname}
                    onChange={v => set('nickname', v)}
                    placeholder="เช่น นิค, Karinaa"
                    icon="fa-user-tag"
                  />
                  <div className="adm-mem-field">
                    <label className="adm-mem-label">บทบาทในระบบ (Role)</label>
                    <select
                      className="adm-mem-select"
                      value={form.role}
                      onChange={e => set('role', e.target.value)}
                    >
                      <option value="member">Member (ผู้เล่นทั่วไป)</option>
                      <option value="admin">Admin (ผู้ดูแลระบบ)</option>
                    </select>
                  </div>
                </div>
              </div>

              {/* Personal Details */}
              <div className="adm-mem-card">
                <div className="adm-mem-card-title">
                  <i className="fas fa-address-card" /> ข้อมูลส่วนตัว
                </div>
                <div className="adm-mem-grid-2">
                  <MemberField
                    label="ชื่อจริง"
                    value={form.firstname}
                    onChange={v => set('firstname', v)}
                    placeholder="ชื่อจริง"
                    icon="fa-user"
                  />
                  <MemberField
                    label="นามสกุล"
                    value={form.lastname}
                    onChange={v => set('lastname', v)}
                    placeholder="นามสกุล"
                    icon="fa-user"
                  />
                </div>
                <div className="adm-mem-grid-2">
                  <MemberField
                    label="อีเมล"
                    value={form.email}
                    onChange={v => set('email', v)}
                    placeholder="email@example.com"
                    type="email"
                    icon="fa-envelope"
                  />
                  <MemberField
                    label="เบอร์โทรศัพท์"
                    value={form.tel_no}
                    onChange={v => set('tel_no', v)}
                    placeholder="08x-xxx-xxxx"
                    icon="fa-phone"
                  />
                </div>
                <MemberField
                  label="ตำแหน่ง (แสดงในหน้า Team)"
                  value={form.position}
                  onChange={v => set('position', v)}
                  placeholder="เช่น Game Master, Story Designer, DM"
                  icon="fa-briefcase"
                />
              </div>

              {/* Avatar Picture */}
              <div className="adm-mem-card">
                <div className="adm-mem-card-title">
                  <i className="fas fa-camera" /> รูปโปรไฟล์
                </div>
                <MemberField
                  label="URL รูปโปรไฟล์ (Image URL)"
                  value={form.pictureUrl}
                  onChange={v => set('pictureUrl', v)}
                  placeholder="https://profile.line-scdn.net/..."
                  icon="fa-link"
                />
                {form.pictureUrl && (
                  <div style={{ marginTop: 10, display: 'flex', alignItems: 'center', gap: 14, padding: '10px 14px', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 10 }}>
                    <img
                      src={form.pictureUrl}
                      alt="Avatar Preview"
                      style={{ width: 56, height: 56, borderRadius: 10, objectFit: 'cover', border: '1px solid #cbd5e1' }}
                      onError={e => e.currentTarget.style.display = 'none'}
                    />
                    <div>
                      <div style={{ fontSize: 12, fontWeight: 700, color: '#0f172a' }}>พรีวิวรูปโปรไฟล์</div>
                      <div style={{ fontSize: 11, color: '#64748b' }}>รูปภาพแสดงบนหน้าเว็บ บิล และโปรไฟล์ผู้เล่น</div>
                    </div>
                  </div>
                )}
              </div>
            </>
          )}

          {/* ═════════ TAB 2: ACHIEVEMENTS ═════════ */}
          {activeTab === 'achievements' && (
            <div className="adm-mem-card">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
                <div>
                  <div className="adm-mem-card-title" style={{ margin: 0 }}>
                    <i className="fas fa-medal" /> รายการความสำเร็จ ({form.achievements.length}/{totalAchievements})
                  </div>
                  <div style={{ fontSize: 11.5, color: '#64748b', marginTop: 3 }}>
                    คลิกเพื่อเปิด/ปิดเหรียญรางวัลให้กับสมาชิกท่านนี้
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button type="button" className="adm-mem-chip" onClick={selectAllAchievements}>
                    เลือกทั้งหมด
                  </button>
                  <button type="button" className="adm-mem-chip" onClick={clearAchievements}>
                    ล้างทั้งหมด
                  </button>
                </div>
              </div>

              {/* Rarity Filter */}
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 16, padding: '8px 10px', background: '#f8fafc', borderRadius: 8, border: '1px solid #e2e8f0' }}>
                <button
                  type="button"
                  className={`adm-mem-chip ${rarityFilter === 'ALL' ? 'active' : ''}`}
                  onClick={() => setRarityFilter('ALL')}
                >
                  ทั้งหมด ({totalAchievements})
                </button>
                {Object.values(RARITY).map(r => (
                  <button
                    key={r.id}
                    type="button"
                    className={`adm-mem-chip ${rarityFilter === r.id ? 'active' : ''}`}
                    onClick={() => setRarityFilter(r.id)}
                  >
                    {r.label}
                  </button>
                ))}
              </div>

              {/* Achievements grouped by rarity */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                {visibleRarities.map(({ rarity: rar, items }) => (
                  <div key={rar.id}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, fontWeight: 800, textTransform: 'uppercase', letterSpacing: '0.08em', color: rar.color, marginBottom: 8 }}>
                      <span style={{ width: 7, height: 7, borderRadius: '50%', background: rar.color }} />
                      {rar.label} ({items.length})
                    </div>
                    <div className="adm-mem-ach-grid">
                      {items.map(ach => {
                        const on = form.achievements.includes(ach.id)
                        return (
                          <button
                            key={ach.id}
                            type="button"
                            className={`adm-mem-ach-card ${on ? 'on' : ''}`}
                            style={{
                              '--ac': ach.color,
                              '--ab': ach.bg,
                              '--abr': ach.border
                            }}
                            onClick={() => toggleAchievement(ach.id)}
                          >
                            <div className="adm-mem-ach-icon">
                              <i className={`fas ${ach.icon}`} />
                            </div>
                            <div className="adm-mem-ach-body">
                              <div className="adm-mem-ach-name">{ach.label}</div>
                              <div className="adm-mem-ach-th">{ach.labelTH}</div>
                              <div className="adm-mem-ach-desc">{ach.descTH}</div>
                            </div>
                            {on && (
                              <div className="adm-mem-ach-check">
                                <i className="fas fa-check" />
                              </div>
                            )}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

        </div>

        {/* ── FOOTER ── */}
        <div className="adm-mem-footer">
          <div style={{ fontSize: 12, color: '#64748b' }}>
            สถานะ: <strong style={{ color: '#0f172a' }}>{form.role.toUpperCase()}</strong> · ปลดล็อค <strong>{form.achievements.length}</strong> รางวัล
          </div>
          <div style={{ display: 'flex', gap: 10 }}>
            <button
              type="button"
              className="btn-secondary"
              onClick={onClose}
              disabled={saving}
              style={{ padding: '9px 18px', borderRadius: 9, fontSize: 13, fontWeight: 700, cursor: 'pointer' }}
            >
              ยกเลิก
            </button>
            <button
              type="button"
              className="adm-btn-red"
              onClick={save}
              disabled={saving}
              style={{ minWidth: 120, padding: '9px 20px', borderRadius: 9, fontSize: 13, fontWeight: 700 }}
            >
              {saving ? (
                <>
                  <i className="fas fa-spinner fa-spin" /> กำลังบันทึก...
                </>
              ) : (
                <>
                  <i className="fas fa-save" /> บันทึกข้อมูล
                </>
              )}
            </button>
          </div>
        </div>

      </div>
    </div>
  )
}

// ─── Member Row Item ─────────────────────────────────────────────────────────
function MemberRowItem({ member, isAdm, onOpenHistory, onOpenEdit }) {
  const name = member.nickname || `${member.firstname || ''} ${member.lastname || ''}`.trim() || 'ไม่มีชื่อ'
  const realName = [member.firstname, member.lastname].filter(Boolean).join(' ')
  const showRealName = member.nickname && realName && realName !== member.nickname
  const achievements = getMemberAchievements(member)

  return (
    <div
      className={`adm-member-row${isAdm ? ' is-admin' : ''}`}
      style={{
        padding: '12px 16px',
        borderBottom: '1px solid #f1f5f9',
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        background: isAdm ? 'rgba(254, 243, 199, 0.14)' : '#ffffff',
        transition: 'background 0.15s ease',
      }}
    >
      <div className="adm-member-ava large" style={{ position: 'relative', flexShrink: 0 }}>
        {member.pictureUrl ? (
          <img
            src={member.pictureUrl}
            alt=""
            onError={(e) => { e.currentTarget.style.display = 'none' }}
          />
        ) : (
          <span style={{ fontWeight: 700 }}>{name[0]}</span>
        )}
        {isAdm && (
          <div className="adm-crown" style={{ color: '#f59e0b', fontSize: 13 }}>
            <i className="fas fa-crown" />
          </div>
        )}
      </div>

      <div className="adm-list-info" style={{ flex: 1, minWidth: 0 }}>
        <div className="adm-list-name" style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <span style={{ fontWeight: 700, color: '#0f172a', fontSize: 14 }}>{name}</span>
          {showRealName && (
            <span style={{ fontSize: 12, fontWeight: 500, color: '#64748b' }}>
              ({realName})
            </span>
          )}
          {achievements.map((id) => {
            const ach = ACHIEVEMENTS[id]
            if (!ach) return null
            return (
              <span
                key={id}
                className="adm-ach-inline"
                style={{
                  color: ach.color,
                  background: ach.bg,
                  border: `1px solid ${ach.border}`,
                  fontSize: 11,
                  padding: '1px 7px',
                  borderRadius: 12,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                }}
              >
                <i className={`fas ${ach.icon}`} /> {ach.label}
              </span>
            )
          })}
        </div>

        <div className="adm-list-sub" style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginTop: 3, fontSize: 12, color: '#64748b' }}>
          {member.email && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <i className="fas fa-envelope" style={{ fontSize: 10, opacity: 0.7 }} /> {member.email}
            </span>
          )}
          {member.tel_no && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              {member.email && <span style={{ opacity: 0.4 }}>·</span>}
              <i className="fas fa-phone" style={{ fontSize: 10, opacity: 0.7 }} /> {member.tel_no}
            </span>
          )}
          {member.position && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: '#0284c7', fontWeight: 600 }}>
              {(member.email || member.tel_no) && <span style={{ opacity: 0.4, color: '#64748b' }}>·</span>}
              <i className="fas fa-briefcase" style={{ fontSize: 10 }} /> {member.position}
            </span>
          )}
          {isAdm && (
            <span
              className="adm-badge"
              style={{
                background: '#fef3c7',
                color: '#b45309',
                border: '1px solid #fde68a',
                fontSize: 10,
                padding: '1px 7px',
                borderRadius: 4,
                fontWeight: 700,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 3,
                marginLeft: 4,
              }}
            >
              <i className="fas fa-shield-halved" style={{ fontSize: 9 }} /> Admin
            </span>
          )}
        </div>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
        <button
          type="button"
          className="adm-icon-btn"
          style={{
            color: 'var(--crimson-500)',
            borderColor: 'rgba(239,68,68,0.2)',
            background: 'rgba(239,68,68,0.06)',
            width: 34,
            height: 34,
            borderRadius: 8,
            border: '1px solid rgba(239,68,68,0.2)',
            cursor: 'pointer',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
          onClick={onOpenHistory}
          title="ดูประวัติการเล่น & บิลย้อนหลังของสมาชิกคนนี้"
        >
          <i className="fas fa-receipt" />
        </button>
        <button
          type="button"
          className="adm-icon-btn adm-edit"
          style={{
            width: 34,
            height: 34,
            borderRadius: 8,
            cursor: 'pointer',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
          onClick={onOpenEdit}
          title="แก้ไขข้อมูล"
        >
          <i className="fas fa-edit" />
        </button>
      </div>
    </div>
  )
}

// ─── Members Tab ──────────────────────────────────────────────────────────────
function MembersTab({ members, allGames = [], showToast, onViewMemberHistory }) {
  const [search, setSearch]                 = useState('')
  const [roleFilter, setRoleFilter]         = useState('ALL') // 'ALL' | 'admin' | 'member'
  const [criteriaFilter, setCriteriaFilter] = useState('ALL') // 'ALL' | 'with_tel' | 'with_email' | 'with_ach'
  const [sortBy, setSortBy]                 = useState('name_asc') // 'name_asc' | 'name_desc' | 'ach_desc' | 'recent'
  const [editMember, setEditMember]         = useState(null)
  const [historyMember, setHistoryMember]   = useState(null)
  const [allPayments, setAllPayments]       = useState([])
  const [receiptSettings, setReceiptSettings] = useState(DEFAULT_RECEIPT_SETTINGS)
  const [slipModalPayment, setSlipModalPayment] = useState(null)
  const [editingPayment, setEditingPayment] = useState(null)
  const [syncingTiers, setSyncingTiers]     = useState(false)

  const handleBatchSyncTierAchievements = async () => {
    if (!window.confirm('ยืนยันคำนวณและอัปเดต Bronze (>30%), Silver (>50%), Gold (>80%), Water Man (>=80% เครื่องดื่ม) ให้สมาชิกทุกคนตามประวัติการเล่นจริงหรือไม่?')) return
    setSyncingTiers(true)
    try {
      const [phSnap, paySnap] = await Promise.all([
        getDocs(collection(db, 'playHistory')),
        getDocs(collection(db, 'payments'))
      ])
      const phDocs = phSnap.docs
      const payDocs = paySnap.docs

      const phByUser = new Map()
      phDocs.forEach(d => {
        const uid = d.data().userId
        if (uid) {
          if (!phByUser.has(uid)) phByUser.set(uid, [])
          phByUser.get(uid).push(d)
        }
      })

      const payByUser = new Map()
      payDocs.forEach(d => {
        const data = d.data()
        const uids = new Set(data.memberUids || [])
        if (Array.isArray(data.members)) {
          data.members.forEach(m => { if (m.uid) uids.add(m.uid) })
        }
        if (data.userId) uids.add(data.userId)
        uids.forEach(uid => {
          if (!payByUser.has(uid)) payByUser.set(uid, [])
          payByUser.get(uid).push(d)
        })
      })

      let updatedCount = 0
      for (const m of members) {
        const userPh = phByUser.get(m.id) || []
        const userPay = payByUser.get(m.id) || []
        const res = await syncMemberTierAchievements(db, m.id, userPh, allGames, m, userPay)
        if (res?.changed) updatedCount++
      }

      if (showToast) showToast(`ซิงค์สำเร็จ: อัปเดตสถานะความสำเร็จอัตโนมัติสมาชิกไป ${updatedCount} คน`, 'success')
    } catch (err) {
      console.error('Batch sync tiers error:', err)
      if (showToast) showToast(`เกิดข้อผิดพลาดในการซิงค์: ${err.message}`, 'error')
    } finally {
      setSyncingTiers(false)
    }
  }

  useEffect(() => {
    const unsub = onSnapshot(query(collection(db, 'payments'), orderBy('paidAt', 'desc')), snap => {
      setAllPayments(snap.docs.map(d => ({ id: d.id, ...d.data() })))
    })
    getDoc(doc(db, 'settings', 'receipt')).then(snap => {
      if (snap.exists()) {
        setReceiptSettings({
          ...DEFAULT_RECEIPT_SETTINGS,
          ...snap.data(),
          paymentSlip: { ...DEFAULT_RECEIPT_SETTINGS.paymentSlip, ...(snap.data().paymentSlip || {}) },
        })
      }
    }).catch(e => console.warn(e))
    return unsub
  }, [])

  // Statistical counters
  const adminTotal   = useMemo(() => members.filter(m => m.role === 'admin').length, [members])
  const regularTotal = useMemo(() => members.filter(m => m.role !== 'admin').length, [members])
  const withTelTotal = useMemo(() => members.filter(m => !!m.tel_no).length, [members])
  const withAchTotal = useMemo(() => members.filter(m => getMemberAchievements(m).length > 0).length, [members])

  // Filter & Sort computation
  const { adminMembers, regularMembers, totalMatched } = useMemo(() => {
    const q = search.trim().toLowerCase()
    const cleanQ = q.replace(/[-\s]/g, '')

    const matches = (m) => {
      // 1. Search Query
      if (q) {
        const nick   = (m.nickname || '').toLowerCase()
        const first  = (m.firstname || '').toLowerCase()
        const last   = (m.lastname || '').toLowerCase()
        const full   = `${first} ${last}`.trim().toLowerCase()
        const email  = (m.email || '').toLowerCase()
        const tel    = (m.tel_no || '').replace(/[-\s]/g, '').toLowerCase()
        const rawTel = (m.tel_no || '').toLowerCase()
        const pos    = (m.position || '').toLowerCase()
        const id     = (m.id || '').toLowerCase()

        const found =
          nick.includes(q) ||
          first.includes(q) ||
          last.includes(q) ||
          full.includes(q) ||
          email.includes(q) ||
          pos.includes(q) ||
          id.includes(q) ||
          rawTel.includes(q) ||
          (cleanQ && tel.includes(cleanQ))

        if (!found) return false
      }

      // 2. Role Filter
      if (roleFilter === 'admin' && m.role !== 'admin') return false
      if (roleFilter === 'member' && m.role === 'admin') return false

      // 3. Criteria Filter
      if (criteriaFilter === 'with_tel' && !m.tel_no) return false
      if (criteriaFilter === 'with_email' && !m.email) return false
      if (criteriaFilter === 'with_ach' && getMemberAchievements(m).length === 0) return false

      return true
    }

    const matched = members.filter(matches)

    // Separate into Admin and Regular Member arrays
    const admins = matched.filter(m => m.role === 'admin')
    const regulars = matched.filter(m => m.role !== 'admin')

    // Sort function
    const sortFn = (a, b) => {
      const nameA = (a.nickname || a.firstname || a.name || '').toLowerCase()
      const nameB = (b.nickname || b.firstname || b.name || '').toLowerCase()

      if (sortBy === 'name_asc') {
        return nameA.localeCompare(nameB, 'th')
      }
      if (sortBy === 'name_desc') {
        return nameB.localeCompare(nameA, 'th')
      }
      if (sortBy === 'ach_desc') {
        const achA = getMemberAchievements(a).length
        const achB = getMemberAchievements(b).length
        if (achB !== achA) return achB - achA
        return nameA.localeCompare(nameB, 'th')
      }
      if (sortBy === 'recent') {
        const timeA = a.createdAt?.seconds || 0
        const timeB = b.createdAt?.seconds || 0
        return timeB - timeA
      }
      return nameA.localeCompare(nameB, 'th')
    }

    admins.sort(sortFn)
    regulars.sort(sortFn)

    return {
      adminMembers: admins,
      regularMembers: regulars,
      totalMatched: matched.length,
    }
  }, [members, search, roleFilter, criteriaFilter, sortBy])

  const isFiltered = !!search || roleFilter !== 'ALL' || criteriaFilter !== 'ALL' || sortBy !== 'name_asc'
  const handleResetFilters = () => {
    setSearch('')
    setRoleFilter('ALL')
    setCriteriaFilter('ALL')
    setSortBy('name_asc')
  }

  return (
    <>
      <div className="adm-card" style={{ background: '#ffffff', borderRadius: 16, border: '1px solid rgba(0,0,0,0.08)', padding: 20 }}>
        {/* Card Header with Totals */}
        <div className="adm-card-header" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16, flexWrap: 'wrap', gap: 10 }}>
          <div className="adm-card-title" style={{ fontSize: 16, fontWeight: 800, color: '#0f172a', display: 'flex', alignItems: 'center', gap: 8 }}>
            <i className="fas fa-users" style={{ color: '#10b981' }} />
            <span>สมาชิกทั้งหมด ({members.length})</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{
              background: '#fef3c7',
              color: '#b45309',
              border: '1px solid #fde68a',
              padding: '3px 10px',
              borderRadius: 20,
              fontSize: 11,
              fontWeight: 700,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
            }}>
              <i className="fas fa-shield-halved" /> แอดมิน {adminTotal}
            </span>
            <span style={{
              background: '#f1f5f9',
              color: '#475569',
              border: '1px solid #e2e8f0',
              padding: '3px 10px',
              borderRadius: 20,
              fontSize: 11,
              fontWeight: 700,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
            }}>
              <i className="fas fa-user-group" /> สมาชิก {regularTotal}
            </span>
            <button
              type="button"
              disabled={syncingTiers}
              onClick={handleBatchSyncTierAchievements}
              style={{
                background: '#f8fafc',
                color: '#0284c7',
                border: '1px solid #bae6fd',
                padding: '3px 12px',
                borderRadius: 20,
                fontSize: 11,
                fontWeight: 700,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                cursor: syncingTiers ? 'wait' : 'pointer',
              }}
              title="คำนวณและอัปเดต Bronze (>30%), Silver (>50%), Gold (>80%) ให้สมาชิกทุกคนโดยอัตโนมัติ"
            >
              <i className={syncingTiers ? 'fas fa-spinner fa-spin' : 'fas fa-arrows-rotate'} />
              <span>{syncingTiers ? 'กำลังคำนวณ...' : 'ซิงค์ Bronze / Silver / Gold'}</span>
            </button>
          </div>
        </div>

        {/* ── Search & Filter Controls ── */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 16 }}>
          {/* Row 1: Search Box + Dropdown Selects */}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
            {/* Search Input with Icon and Clear button */}
            <div style={{ position: 'relative', flex: '1 1 240px', minWidth: 220 }}>
              <i className="fas fa-search" style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', color: '#94a3b8', fontSize: 13 }} />
              <input
                type="text"
                className="adm-input"
                placeholder="ค้นหาชื่อเล่น, ชื่อจริง, อีเมล, เบอร์โทร, ตำแหน่ง..."
                value={search}
                onChange={e => setSearch(e.target.value)}
                style={{
                  paddingLeft: 34,
                  paddingRight: search ? 32 : 12,
                  width: '100%',
                  boxSizing: 'border-box',
                  height: 38,
                  borderRadius: 10,
                  fontSize: 13,
                  border: '1px solid #cbd5e1',
                }}
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch('')}
                  title="ล้างข้อความค้นหา"
                  style={{
                    position: 'absolute',
                    right: 8,
                    top: '50%',
                    transform: 'translateY(-50%)',
                    background: 'none',
                    border: 'none',
                    color: '#94a3b8',
                    cursor: 'pointer',
                    padding: 4,
                  }}
                >
                  <i className="fas fa-times" />
                </button>
              )}
            </div>

            {/* Role Filter Dropdown */}
            <select
              className="adm-input"
              style={{ width: 'auto', minWidth: 140, height: 38, fontSize: 13, cursor: 'pointer', borderRadius: 10, border: '1px solid #cbd5e1' }}
              value={roleFilter}
              onChange={e => setRoleFilter(e.target.value)}
            >
              <option value="ALL">ทุกยศ ({members.length})</option>
              <option value="admin">ผู้ดูแลระบบ ({adminTotal})</option>
              <option value="member">สมาชิกทั่วไป ({regularTotal})</option>
            </select>

            {/* Criteria Dropdown */}
            <select
              className="adm-input"
              style={{ width: 'auto', minWidth: 140, height: 38, fontSize: 13, cursor: 'pointer', borderRadius: 10, border: '1px solid #cbd5e1' }}
              value={criteriaFilter}
              onChange={e => setCriteriaFilter(e.target.value)}
            >
              <option value="ALL">เงื่อนไขทั้งหมด</option>
              <option value="with_tel">มีเบอร์โทร ({withTelTotal})</option>
              <option value="with_email">มีอีเมล</option>
              <option value="with_ach">มีเหรียญ/ตรา ({withAchTotal})</option>
            </select>

            {/* Sort Dropdown */}
            <select
              className="adm-input"
              style={{ width: 'auto', minWidth: 140, height: 38, fontSize: 13, cursor: 'pointer', borderRadius: 10, border: '1px solid #cbd5e1' }}
              value={sortBy}
              onChange={e => setSortBy(e.target.value)}
            >
              <option value="name_asc">ชื่อ (ก-ฮ / A-Z)</option>
              <option value="name_desc">ชื่อ (ฮ-ก / Z-A)</option>
              <option value="ach_desc">ตราความสำเร็จมากสุด</option>
              <option value="recent">เพิ่มล่าสุด</option>
            </select>
          </div>

          {/* Row 2: Quick Filter Pills & Result Stats */}
          <div style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 8,
            padding: '8px 12px',
            background: '#f8fafc',
            borderRadius: 10,
            border: '1px solid #e2e8f0',
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 11, fontWeight: 700, color: '#64748b', textTransform: 'uppercase' }}>ทางลัด:</span>
              <button
                type="button"
                onClick={() => { setRoleFilter('ALL'); setCriteriaFilter('ALL') }}
                style={{
                  padding: '3px 10px',
                  borderRadius: 16,
                  fontSize: 12,
                  fontWeight: 600,
                  cursor: 'pointer',
                  border: '1px solid',
                  borderColor: roleFilter === 'ALL' && criteriaFilter === 'ALL' ? 'var(--red, #e11d48)' : '#cbd5e1',
                  background: roleFilter === 'ALL' && criteriaFilter === 'ALL' ? 'var(--red, #e11d48)' : '#ffffff',
                  color: roleFilter === 'ALL' && criteriaFilter === 'ALL' ? '#ffffff' : '#475569',
                  transition: 'all 0.15s ease',
                }}
              >
                ทั้งหมด ({members.length})
              </button>
              <button
                type="button"
                onClick={() => setRoleFilter(roleFilter === 'admin' ? 'ALL' : 'admin')}
                style={{
                  padding: '3px 10px',
                  borderRadius: 16,
                  fontSize: 12,
                  fontWeight: 600,
                  cursor: 'pointer',
                  border: '1px solid',
                  borderColor: roleFilter === 'admin' ? '#d97706' : '#cbd5e1',
                  background: roleFilter === 'admin' ? '#fef3c7' : '#ffffff',
                  color: roleFilter === 'admin' ? '#92400e' : '#475569',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  transition: 'all 0.15s ease',
                }}
              >
                <i className="fas fa-shield-halved" /> แอดมิน ({adminTotal})
              </button>
              <button
                type="button"
                onClick={() => setRoleFilter(roleFilter === 'member' ? 'ALL' : 'member')}
                style={{
                  padding: '3px 10px',
                  borderRadius: 16,
                  fontSize: 12,
                  fontWeight: 600,
                  cursor: 'pointer',
                  border: '1px solid',
                  borderColor: roleFilter === 'member' ? '#2563eb' : '#cbd5e1',
                  background: roleFilter === 'member' ? '#dbeafe' : '#ffffff',
                  color: roleFilter === 'member' ? '#1e40af' : '#475569',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  transition: 'all 0.15s ease',
                }}
              >
                <i className="fas fa-user-group" /> สมาชิก ({regularTotal})
              </button>
              <button
                type="button"
                onClick={() => setCriteriaFilter(criteriaFilter === 'with_tel' ? 'ALL' : 'with_tel')}
                style={{
                  padding: '3px 10px',
                  borderRadius: 16,
                  fontSize: 12,
                  fontWeight: 600,
                  cursor: 'pointer',
                  border: '1px solid',
                  borderColor: criteriaFilter === 'with_tel' ? '#059669' : '#cbd5e1',
                  background: criteriaFilter === 'with_tel' ? '#d1fae5' : '#ffffff',
                  color: criteriaFilter === 'with_tel' ? '#065f46' : '#475569',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  transition: 'all 0.15s ease',
                }}
              >
                <i className="fas fa-phone" /> มีเบอร์โทร ({withTelTotal})
              </button>
              <button
                type="button"
                onClick={() => setCriteriaFilter(criteriaFilter === 'with_ach' ? 'ALL' : 'with_ach')}
                style={{
                  padding: '3px 10px',
                  borderRadius: 16,
                  fontSize: 12,
                  fontWeight: 600,
                  cursor: 'pointer',
                  border: '1px solid',
                  borderColor: criteriaFilter === 'with_ach' ? '#7c3aed' : '#cbd5e1',
                  background: criteriaFilter === 'with_ach' ? '#ede9fe' : '#ffffff',
                  color: criteriaFilter === 'with_ach' ? '#5b21b6' : '#475569',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  transition: 'all 0.15s ease',
                }}
              >
                <i className="fas fa-award" /> มีเหรียญ/ตรา ({withAchTotal})
              </button>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span style={{ fontSize: 12, color: '#64748b', fontWeight: 600 }}>
                แสดง <strong>{totalMatched}</strong> จาก {members.length} คน
              </span>
              {isFiltered && (
                <button
                  type="button"
                  onClick={handleResetFilters}
                  style={{
                    border: 'none',
                    background: 'none',
                    color: 'var(--crimson-500, #e11d48)',
                    fontSize: 12,
                    fontWeight: 700,
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    padding: '2px 6px',
                    borderRadius: 4,
                  }}
                >
                  <i className="fas fa-rotate-left" /> ล้างตัวกรอง
                </button>
              )}
            </div>
          </div>

          {/* Hint Line */}
          <div className="adm-members-hint" style={{ margin: '2px 0 6px', fontSize: 12, color: '#64748b' }}>
            <i className="fas fa-receipt" style={{ marginRight: 4, color: 'var(--crimson-500)' }} /> ดูประวัติการเล่นและบิลย้อนหลัง · <i className="fas fa-edit" style={{ margin: '0 4px', color: '#2563eb' }} /> แก้ไขข้อมูล
          </div>
        </div>

        {/* ── 1. ADMIN SECTION (แยกกรอบด้านบนสุดตามคำสั่ง) ── */}
        {(roleFilter === 'ALL' || roleFilter === 'admin') && (
          <div style={{
            background: '#ffffff',
            border: '1.5px solid rgba(245, 158, 11, 0.4)',
            borderRadius: 14,
            marginBottom: 20,
            overflow: 'hidden',
            boxShadow: '0 4px 16px -2px rgba(245, 158, 11, 0.08), 0 1px 3px rgba(0, 0, 0, 0.03)',
          }}>
            {/* Header ของกรอบ Admin */}
            <div style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '12px 16px',
              background: 'linear-gradient(135deg, rgba(254, 243, 199, 0.7) 0%, rgba(254, 243, 199, 0.3) 100%)',
              borderBottom: '1px solid rgba(245, 158, 11, 0.25)',
              flexWrap: 'wrap',
              gap: 8,
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <div style={{
                  width: 34,
                  height: 34,
                  borderRadius: 8,
                  background: '#fef3c7',
                  border: '1px solid #fde68a',
                  color: '#b45309',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontSize: 15,
                }}>
                  <i className="fas fa-shield-halved" />
                </div>
                <div>
                  <div style={{ fontWeight: 800, fontSize: 14, color: '#92400e', display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span>ผู้ดูแลระบบ (Admin)</span>
                    <span style={{
                      background: '#b45309',
                      color: '#ffffff',
                      fontSize: 11,
                      fontWeight: 700,
                      padding: '1px 8px',
                      borderRadius: 20,
                    }}>
                      {adminMembers.length} คน
                    </span>
                  </div>
                  <div style={{ fontSize: 11, color: '#b45309', opacity: 0.85 }}>สิทธิ์เข้าถึงระบบจัดการ คลังสคริปต์ บิล และสมาชิก</div>
                </div>
              </div>
              <div style={{
                fontSize: 11,
                fontWeight: 700,
                color: '#b45309',
                background: 'rgba(255, 255, 255, 0.85)',
                padding: '4px 10px',
                borderRadius: 20,
                border: '1px solid rgba(245, 158, 11, 0.3)',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
              }}>
                <i className="fas fa-crown" /> Admin Priority
              </div>
            </div>

            {/* รายชื่อแอดมิน */}
            {adminMembers.length > 0 ? (
              <div>
                {adminMembers.map(m => (
                  <MemberRowItem
                    key={m.id}
                    member={m}
                    isAdm={true}
                    onOpenHistory={() => setHistoryMember(m)}
                    onOpenEdit={() => setEditMember(m)}
                  />
                ))}
              </div>
            ) : (
              <div style={{ padding: '24px 16px', textAlign: 'center', color: '#94a3b8', fontSize: 13 }}>
                <i className="fas fa-user-shield" style={{ marginRight: 6, fontSize: 16 }} />
                {search ? 'ไม่พบผู้ดูแลระบบที่ตรงกับคำค้นหา' : 'ไม่มีรายชื่อผู้ดูแลระบบตามตัวกรองนี้'}
              </div>
            )}
          </div>
        )}

        {/* ── 2. REGULAR MEMBERS SECTION (แยกกรอบสมาชิกล่างลงมา) ── */}
        {(roleFilter === 'ALL' || roleFilter === 'member') && (
          <div style={{
            background: '#ffffff',
            border: '1px solid #e2e8f0',
            borderRadius: 14,
            overflow: 'hidden',
            boxShadow: '0 2px 8px -2px rgba(0, 0, 0, 0.04)',
          }}>
            {/* Header ของกรอบ Regular Members */}
            <div style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '12px 16px',
              background: '#f8fafc',
              borderBottom: '1px solid #e2e8f0',
              flexWrap: 'wrap',
              gap: 8,
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <div style={{
                  width: 34,
                  height: 34,
                  borderRadius: 8,
                  background: '#e0f2fe',
                  border: '1px solid #bae6fd',
                  color: '#0284c7',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontSize: 15,
                }}>
                  <i className="fas fa-users" />
                </div>
                <div>
                  <div style={{ fontWeight: 800, fontSize: 14, color: '#0f172a', display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span>สมาชิกทั่วไป (Members)</span>
                    <span style={{
                      background: '#e2e8f0',
                      color: '#334155',
                      fontSize: 11,
                      fontWeight: 700,
                      padding: '1px 8px',
                      borderRadius: 20,
                    }}>
                      {regularMembers.length} คน
                    </span>
                  </div>
                  <div style={{ fontSize: 11, color: '#64748b' }}>รายชื่อสมาชิกและลูกค้าในระบบ SOFUN CLUB</div>
                </div>
              </div>
            </div>

            {/* รายชื่อสมาชิกทั่วไป */}
            {regularMembers.length > 0 ? (
              <div>
                {regularMembers.map(m => (
                  <MemberRowItem
                    key={m.id}
                    member={m}
                    isAdm={false}
                    onOpenHistory={() => setHistoryMember(m)}
                    onOpenEdit={() => setEditMember(m)}
                  />
                ))}
              </div>
            ) : (
              <div style={{ padding: '24px 16px', textAlign: 'center', color: '#94a3b8', fontSize: 13 }}>
                <i className="fas fa-user-group" style={{ marginRight: 6, fontSize: 16 }} />
                {search ? 'ไม่พบสมาชิกทั่วไปที่ตรงกับคำค้นหา' : 'ไม่มีรายชื่อสมาชิกทั่วไปตามตัวกรองนี้'}
              </div>
            )}
          </div>
        )}

        {/* ── Overall Empty State (ถ้าทั้งสองกรอบไม่มีสมาชิกเลย) ── */}
        {adminMembers.length === 0 && regularMembers.length === 0 && (
          <div style={{
            textAlign: 'center',
            padding: '44px 20px',
            background: '#ffffff',
            borderRadius: 14,
            border: '1px dashed #cbd5e1',
            margin: '16px 0',
          }}>
            <div style={{
              width: 44,
              height: 44,
              borderRadius: '50%',
              background: '#f1f5f9',
              color: '#94a3b8',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              margin: '0 auto 10px',
              fontSize: 18,
            }}>
              <i className="fas fa-search" />
            </div>
            <div style={{ fontWeight: 700, fontSize: 15, color: '#1e293b', marginBottom: 4 }}>
              ไม่พบข้อมูลสมาชิก
            </div>
            <div style={{ fontSize: 12, color: '#64748b', marginBottom: 14 }}>
              ลองค้นหาด้วยคำอื่น หรือคลิกล้างตัวกรองเพื่อดูสมาชิกทั้งหมด
            </div>
            {isFiltered && (
              <button
                type="button"
                onClick={handleResetFilters}
                className="adm-btn-red"
                style={{ fontSize: 12, padding: '6px 16px', borderRadius: 8 }}
              >
                <i className="fas fa-rotate-left" /> ล้างตัวกรองทั้งหมด
              </button>
            )}
          </div>
        )}
      </div>

      {editMember && (
        <EditMemberModal
          member={editMember}
          onClose={() => setEditMember(null)}
          showToast={showToast}
        />
      )}

      {historyMember && (
        <MemberHistoryModal
          member={historyMember}
          payments={allPayments}
          receiptSettings={receiptSettings}
          onClose={() => setHistoryMember(null)}
          onOpenSlip={(p) => setSlipModalPayment(p)}
          onEditPayment={(p) => setEditingPayment(p)}
          showToast={showToast}
        />
      )}

      {slipModalPayment && (
        <ThermalSlipModal
          payment={slipModalPayment}
          receiptSettings={receiptSettings}
          onClose={() => setSlipModalPayment(null)}
          showToast={showToast}
        />
      )}

      {editingPayment && (
        <EditPaymentModal
          payment={editingPayment}
          allGames={allGames}
          availableMembers={members}
          onClose={() => setEditingPayment(null)}
          showToast={showToast}
        />
      )}
    </>
  )
}

// ─── Menu Edit Modal ──────────────────────────────────────────────────────────
function MenuEditModal({ item, onClose, showToast }) {
  const [name, setName] = useState(item?.name || '')
  const [price, setPrice] = useState(item?.price ?? '')
  const [category, setCategory] = useState(item?.category || 'ของว่าง')
  const [available, setAvailable] = useState(item?.available !== false)
  const [imageFile, setImageFile] = useState(null)
  const [imagePreview, setImagePreview] = useState(item?.imageUrl || item?.image || '')
  const [addons, setAddons] = useState(item?.addons || [])
  const [addonName, setAddonName] = useState('')
  const [addonPrice, setAddonPrice] = useState('')
  const [saving, setSaving] = useState(false)
  const fileInputRef = useRef(null)

  // Close on Escape key
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [onClose])

  const handleImageChange = (e) => {
    const file = e.target.files?.[0]
    if (!file) return
    if (file.size > 5 * 1024 * 1024) {
      showToast('ไฟล์ขนาดใหญ่เกิน 5MB กรุณาเลือกรูปอื่น', 'error')
      return
    }
    setImageFile(file)
    const reader = new FileReader()
    reader.onload = ev => setImagePreview(ev.target.result)
    reader.readAsDataURL(file)
  }

  const handleRemoveImage = (e) => {
    e.stopPropagation()
    e.preventDefault()
    setImageFile(null)
    setImagePreview('')
    if (fileInputRef.current) fileInputRef.current.value = ''
  }

  const addAddon = () => {
    if (!addonName.trim()) return
    setAddons(prev => [...prev, { name: addonName.trim(), price: parseFloat(addonPrice) || 0 }])
    setAddonName('')
    setAddonPrice('')
  }

  const removeAddon = (i) => setAddons(prev => prev.filter((_, idx) => idx !== i))

  const handleSave = async () => {
    if (!name.trim()) {
      showToast('กรุณากรอกชื่อเมนูอาหาร', 'error')
      return
    }
    setSaving(true)
    try {
      let imageUrl = imagePreview ? (item?.imageUrl || item?.image || '') : ''
      if (imageFile) {
        const { ref: storageRef, uploadBytes, getDownloadURL } = await import('firebase/storage')
        const { storage } = await import('../firebase')
        const r = storageRef(storage, `menuImages/${Date.now()}_${imageFile.name}`)
        const snap = await uploadBytes(r, imageFile)
        imageUrl = await getDownloadURL(snap.ref)
      }
      const data = {
        name: name.trim(),
        price: parseFloat(price) || 0,
        category: category.trim() || 'ของว่าง',
        imageUrl,
        available: Boolean(available),
        addons,
        updatedAt: serverTimestamp(),
      }
      if (item?.id) {
        await updateDoc(doc(db, 'menuItems', item.id), data)
        showToast('อัปเดตเมนูสำเร็จ')
      } else {
        await addDoc(collection(db, 'menuItems'), {
          ...data,
          createdAt: serverTimestamp(),
        })
        showToast('เพิ่มเมนูสำเร็จ')
      }
      onClose()
    } catch (e) {
      showToast('บันทึกล้มเหลว: ' + e.message, 'error')
    } finally {
      setSaving(false)
    }
  }

  const CATEGORY_PRESETS = [
    'ของว่าง',
    'เครื่องดื่มแช่เย็น',
    'เครื่องดื่มชง',
    'ม็อกเทล',
    'กาแฟ',
    'ของหวาน',
    'อาหารจานเดียว',
    'กับข้าว',
    'แอลกอฮอล์',
  ]

  return (
    <div className="adm-menu-backdrop" onClick={e => e.target === e.currentTarget && onClose()}>
      <div className="adm-menu-modal">
        <style>{`
          .adm-menu-backdrop {
            position: fixed;
            inset: 0;
            z-index: 3100;
            background: rgba(15, 23, 42, 0.65);
            backdrop-filter: blur(8px);
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 16px;
            animation: scFadeIn 0.2s ease-out;
          }
          .adm-menu-modal {
            background: #ffffff;
            color: #0f172a;
            border: 1px solid rgba(0, 0, 0, 0.08);
            border-radius: 20px;
            width: 100%;
            max-width: 640px;
            max-height: 92vh;
            display: flex;
            flex-direction: column;
            overflow: hidden;
            box-shadow: 0 25px 60px -15px rgba(0, 0, 0, 0.25);
            animation: scSlideUp 0.25s cubic-bezier(0.16, 1, 0.3, 1);
            font-family: 'Google Sans', 'Sarabun', sans-serif;
          }
          .adm-menu-header {
            padding: 18px 24px 16px;
            background: #ffffff;
            border-bottom: 1px solid #e2e8f0;
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 16px;
            flex-shrink: 0;
          }
          .adm-menu-title-box {
            display: flex;
            align-items: center;
            gap: 14px;
            min-width: 0;
          }
          .adm-menu-icon-badge {
            width: 44px;
            height: 44px;
            border-radius: 12px;
            background: #fef2f2;
            border: 1px solid #fee2e2;
            display: flex;
            align-items: center;
            justify-content: center;
            color: #ef4444;
            font-size: 18px;
            flex-shrink: 0;
          }
          .adm-menu-close-btn {
            width: 36px;
            height: 36px;
            border-radius: 50%;
            border: 1px solid #e2e8f0;
            background: #f8fafc;
            color: #64748b;
            display: flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            transition: all 0.15s ease;
          }
          .adm-menu-close-btn:hover {
            background: #fee2e2;
            color: #ef4444;
            border-color: #fca5a5;
          }
          .adm-menu-body {
            padding: 22px 24px;
            overflow-y: auto;
            display: flex;
            flex-direction: column;
            gap: 20px;
            flex: 1;
          }
          .adm-menu-grid-top {
            display: grid;
            grid-template-columns: 130px 1fr;
            gap: 18px;
            align-items: start;
          }
          @media (max-width: 580px) {
            .adm-menu-grid-top {
              grid-template-columns: 1fr;
            }
          }
          .adm-menu-img-card {
            width: 100%;
            height: 130px;
            border-radius: 14px;
            border: 2px dashed #cbd5e1;
            background: #f8fafc;
            position: relative;
            overflow: hidden;
            cursor: pointer;
            display: flex;
            flex-direction: column;
            align-items: center;
            justify-content: center;
            text-align: center;
            padding: 10px;
            transition: all 0.2s ease;
          }
          .adm-menu-img-card:hover {
            border-color: #ef4444;
            background: #fef2f2;
          }
          .adm-menu-img-overlay {
            position: absolute;
            inset: 0;
            background: rgba(15, 23, 42, 0.6);
            display: flex;
            flex-direction: column;
            align-items: center;
            justify-content: center;
            gap: 4px;
            color: #ffffff;
            font-size: 12px;
            font-weight: 600;
            opacity: 0;
            transition: opacity 0.2s ease;
          }
          .adm-menu-img-card:hover .adm-menu-img-overlay {
            opacity: 1;
          }
          .adm-menu-label {
            font-size: 13px;
            font-weight: 600;
            color: #334155;
            margin-bottom: 6px;
            display: flex;
            align-items: center;
            gap: 6px;
          }
          .adm-menu-input {
            width: 100%;
            background: #ffffff;
            border: 1px solid #cbd5e1;
            border-radius: 10px;
            padding: 9px 13px;
            font-size: 14px;
            color: #0f172a;
            outline: none;
            transition: all 0.15s ease;
            box-sizing: border-box;
          }
          .adm-menu-input:focus {
            border-color: #ef4444;
            box-shadow: 0 0 0 3px rgba(239, 68, 68, 0.12);
          }
          .adm-menu-input::placeholder {
            color: #94a3b8;
          }
          .adm-menu-section {
            background: #f8fafc;
            border: 1px solid #e2e8f0;
            border-radius: 14px;
            padding: 14px 16px;
            display: flex;
            flex-direction: column;
            gap: 12px;
          }
          .adm-menu-pill {
            padding: 4px 12px;
            border-radius: 20px;
            font-size: 12px;
            font-weight: 600;
            cursor: pointer;
            border: 1px solid #cbd5e1;
            background: #ffffff;
            color: #475569;
            transition: all 0.15s ease;
          }
          .adm-menu-pill:hover {
            border-color: #94a3b8;
            color: #0f172a;
          }
          .adm-menu-pill.active {
            background: #fee2e2;
            border-color: #f87171;
            color: #b91c1c;
          }
          .adm-menu-addon-chip {
            display: inline-flex;
            align-items: center;
            gap: 8px;
            background: #ffffff;
            border: 1px solid #cbd5e1;
            border-radius: 10px;
            padding: 5px 8px 5px 12px;
            font-size: 12.5px;
            font-weight: 600;
            color: #1e293b;
            box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04);
          }
          .adm-menu-addon-remove {
            background: transparent;
            border: none;
            color: #94a3b8;
            cursor: pointer;
            padding: 3px 6px;
            border-radius: 6px;
            display: flex;
            align-items: center;
            justify-content: center;
            transition: all 0.15s ease;
          }
          .adm-menu-addon-remove:hover {
            color: #ef4444;
            background: #fee2e2;
          }
          .adm-menu-footer {
            padding: 16px 24px;
            background: #f8fafc;
            border-top: 1px solid #e2e8f0;
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 12px;
            flex-shrink: 0;
            flex-wrap: wrap;
          }
          .adm-menu-btn-cancel {
            padding: 9px 18px;
            border-radius: 10px;
            border: 1px solid #cbd5e1;
            background: #ffffff;
            color: #475569;
            font-size: 13.5px;
            font-weight: 600;
            cursor: pointer;
            transition: all 0.15s ease;
          }
          .adm-menu-btn-cancel:hover {
            background: #f1f5f9;
            color: #0f172a;
          }
          .adm-menu-btn-save {
            padding: 9px 22px;
            border-radius: 10px;
            border: none;
            background: #ef4444;
            color: #ffffff;
            font-size: 13.5px;
            font-weight: 700;
            cursor: pointer;
            display: inline-flex;
            align-items: center;
            gap: 8px;
            box-shadow: 0 2px 8px rgba(239, 68, 68, 0.25);
            transition: all 0.15s ease;
          }
          .adm-menu-btn-save:hover:not(:disabled) {
            background: #dc2626;
            box-shadow: 0 4px 12px rgba(239, 68, 68, 0.35);
          }
          .adm-menu-btn-save:disabled {
            opacity: 0.65;
            cursor: not-allowed;
          }
        `}</style>

        {/* Header */}
        <div className="adm-menu-header">
          <div className="adm-menu-title-box">
            <div className="adm-menu-icon-badge">
              <i className="fas fa-utensils" />
            </div>
            <div>
              <div style={{ fontWeight: 800, fontSize: 17, color: '#0f172a' }}>
                {item?.id ? 'แก้ไขข้อมูลเมนูอาหาร' : 'เพิ่มเมนูอาหารใหม่'}
              </div>
              <div style={{ fontSize: 12, color: '#64748b', marginTop: 2 }}>
                {item?.id ? `รหัสอ้างอิง: ${item.id}` : 'กำหนดชื่อ ราคา หมวดหมู่ และตัวเลือกเพิ่มเติม'}
              </div>
            </div>
          </div>
          <button type="button" className="adm-menu-close-btn" onClick={onClose} title="ปิด (Esc)">
            <i className="fas fa-times" />
          </button>
        </div>

        {/* Body */}
        <div className="adm-menu-body">
          {/* Top Grid: Image + Main details */}
          <div className="adm-menu-grid-top">
            {/* Image Upload Box */}
            <div>
              <label className="adm-menu-label">
                <i className="fas fa-image" style={{ color: '#64748b' }} /> รูปภาพเมนู
              </label>
              <div
                className="adm-menu-img-card"
                onClick={() => fileInputRef.current?.click()}
                title="คลิกเพื่ออัปโหลดรูปภาพ"
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  style={{ display: 'none' }}
                  onChange={handleImageChange}
                />
                {imagePreview ? (
                  <>
                    <img
                      src={imagePreview}
                      alt="Menu Preview"
                      style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                    />
                    <div className="adm-menu-img-overlay">
                      <i className="fas fa-camera" style={{ fontSize: 20 }} />
                      <span>เปลี่ยนรูปภาพ</span>
                    </div>
                  </>
                ) : (
                  <>
                    <i className="fas fa-cloud-arrow-up" style={{ fontSize: 26, color: '#94a3b8', marginBottom: 6 }} />
                    <span style={{ fontSize: 12, fontWeight: 700, color: '#475569' }}>เพิ่มรูปภาพ</span>
                    <span style={{ fontSize: 10.5, color: '#94a3b8', marginTop: 2 }}>ไม่เกิน 5MB</span>
                  </>
                )}
              </div>
              {imagePreview && (
                <div style={{ marginTop: 6, textAlign: 'center' }}>
                  <button
                    type="button"
                    onClick={handleRemoveImage}
                    style={{
                      background: 'transparent',
                      border: 'none',
                      color: '#ef4444',
                      fontSize: 11.5,
                      fontWeight: 600,
                      cursor: 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                      padding: '2px 6px',
                    }}
                  >
                    <i className="fas fa-trash-can" /> ลบรูปภาพ
                  </button>
                </div>
              )}
            </div>

            {/* Inputs: Name, Price, Status */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div>
                <label className="adm-menu-label">
                  <i className="fas fa-bowl-food" style={{ color: '#64748b' }} /> ชื่อเมนูอาหาร *
                </label>
                <input
                  className="adm-menu-input"
                  placeholder="เช่น ข้าวกะเพราหมูกรอบ, ไก่ทอดไร้กระดูก"
                  value={name}
                  onChange={e => setName(e.target.value)}
                />
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                <div>
                  <label className="adm-menu-label">
                    <i className="fas fa-tag" style={{ color: '#64748b' }} /> ราคาขาย (฿) *
                  </label>
                  <div style={{ position: 'relative' }}>
                    <span
                      style={{
                        position: 'absolute',
                        left: 12,
                        top: '50%',
                        transform: 'translateY(-50%)',
                        color: '#94a3b8',
                        fontWeight: 700,
                        fontSize: 14,
                        pointerEvents: 'none',
                      }}
                    >
                      ฿
                    </span>
                    <input
                      className="adm-menu-input"
                      type="number"
                      min="0"
                      step="any"
                      placeholder="0"
                      style={{ paddingLeft: 28 }}
                      value={price}
                      onChange={e => setPrice(e.target.value)}
                    />
                  </div>
                </div>

                <div>
                  <label className="adm-menu-label">
                    <i className="fas fa-toggle-on" style={{ color: '#64748b' }} /> สถานะการขาย
                  </label>
                  <button
                    type="button"
                    onClick={() => setAvailable(v => !v)}
                    style={{
                      width: '100%',
                      padding: '9px 12px',
                      borderRadius: 10,
                      border: '1px solid',
                      borderColor: available ? '#a7f3d0' : '#fecdd3',
                      background: available ? '#ecfdf5' : '#fff1f2',
                      color: available ? '#065f46' : '#9f1239',
                      fontSize: 13,
                      fontWeight: 700,
                      cursor: 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 6,
                      transition: 'all 0.15s ease',
                      height: 40,
                    }}
                    title="คลิกเพื่อสลับสถานะ"
                  >
                    <i className={available ? 'fas fa-circle-check' : 'fas fa-circle-pause'} />
                    {available ? 'พร้อมเสิร์ฟ' : 'พักการขาย'}
                  </button>
                </div>
              </div>
            </div>
          </div>

          {/* Category Section */}
          <div className="adm-menu-section">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <label className="adm-menu-label" style={{ margin: 0 }}>
                <i className="fas fa-tags" style={{ color: '#64748b' }} /> หมวดหมู่อาหาร *
              </label>
              <span style={{ fontSize: 11.5, color: '#64748b' }}>คลิกเพื่อเลือกหมวดหมู่อย่างรวดเร็ว</span>
            </div>
            <input
              className="adm-menu-input"
              placeholder="เช่น ของว่าง, เครื่องดื่ม, กับแกล้ม"
              value={category}
              onChange={e => setCategory(e.target.value)}
            />
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {CATEGORY_PRESETS.map(cat => (
                <button
                  key={cat}
                  type="button"
                  className={`adm-menu-pill ${category.trim() === cat ? 'active' : ''}`}
                  onClick={() => setCategory(cat)}
                >
                  {cat}
                </button>
              ))}
            </div>
          </div>

          {/* Add-ons Section */}
          <div className="adm-menu-section">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <label className="adm-menu-label" style={{ margin: 0 }}>
                <i className="fas fa-layer-group" style={{ color: '#64748b' }} /> ตัวเลือกเสริม / Add-ons ({addons.length})
              </label>
              <span style={{ fontSize: 11.5, color: '#64748b' }}>เช่น เพิ่มไข่ดาว, ท็อปปิ้ง, ระดับความหวาน</span>
            </div>

            {/* List of Add-ons */}
            {addons.length > 0 ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                {addons.map((a, i) => (
                  <div key={i} className="adm-menu-addon-chip">
                    <span>{a.name}</span>
                    <span
                      style={{
                        padding: '1px 6px',
                        borderRadius: 6,
                        fontSize: 11,
                        fontWeight: 700,
                        background: a.price > 0 ? '#ecfdf5' : '#f1f5f9',
                        color: a.price > 0 ? '#047857' : '#64748b',
                        border: `1px solid ${a.price > 0 ? '#a7f3d0' : '#e2e8f0'}`,
                      }}
                    >
                      {a.price > 0 ? `+฿${a.price}` : 'ฟรี'}
                    </span>
                    <button
                      type="button"
                      className="adm-menu-addon-remove"
                      onClick={() => removeAddon(i)}
                      title="ลบตัวเลือกนี้"
                    >
                      <i className="fas fa-times" />
                    </button>
                  </div>
                ))}
              </div>
            ) : (
              <div style={{ textAlign: 'center', padding: '10px 0', fontSize: 12.5, color: '#94a3b8' }}>
                <i className="fas fa-cubes-stacked" style={{ marginRight: 6 }} /> ยังไม่มีตัวเลือกเสริมสำหรับเมนูนี้
              </div>
            )}

            {/* Add Add-on Inline Row */}
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <input
                className="adm-menu-input"
                placeholder="ชื่อตัวเลือกเสริม เช่น ไข่ดาว, เพิ่มชีส"
                value={addonName}
                onChange={e => setAddonName(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && addAddon()}
                style={{ flex: 1 }}
              />
              <div style={{ position: 'relative', width: 105, flexShrink: 0 }}>
                <span
                  style={{
                    position: 'absolute',
                    left: 10,
                    top: '50%',
                    transform: 'translateY(-50%)',
                    color: '#94a3b8',
                    fontWeight: 700,
                    fontSize: 13,
                    pointerEvents: 'none',
                  }}
                >
                  ฿
                </span>
                <input
                  className="adm-menu-input"
                  type="number"
                  min="0"
                  step="any"
                  placeholder="0"
                  value={addonPrice}
                  onChange={e => setAddonPrice(e.target.value)}
                  onKeyDown={e => e.key === 'Enter' && addAddon()}
                  style={{ paddingLeft: 24 }}
                />
              </div>
              <button
                type="button"
                onClick={addAddon}
                disabled={!addonName.trim()}
                style={{
                  background: addonName.trim() ? '#0f172a' : '#cbd5e1',
                  color: '#ffffff',
                  border: 'none',
                  borderRadius: 10,
                  padding: '9px 14px',
                  fontSize: 13,
                  fontWeight: 700,
                  cursor: addonName.trim() ? 'pointer' : 'not-allowed',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  height: 40,
                  flexShrink: 0,
                  transition: 'all 0.15s ease',
                }}
              >
                <i className="fas fa-plus" /> เพิ่ม
              </button>
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="adm-menu-footer">
          <span style={{ fontSize: 12, color: '#64748b', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <i className="fas fa-circle-info" style={{ color: '#94a3b8' }} /> เมนูจะซิงค์กับระบบสั่งอาหารทันทีหลังบันทึก
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <button type="button" className="adm-menu-btn-cancel" onClick={onClose}>
              ยกเลิก
            </button>
            <button
              type="button"
              className="adm-menu-btn-save"
              onClick={handleSave}
              disabled={saving}
            >
              {saving ? (
                <>
                  <i className="fas fa-spinner fa-spin" /> กำลังบันทึก...
                </>
              ) : (
                <>
                  <i className="fas fa-floppy-disk" /> บันทึกข้อมูล
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

// ─── Menu Tab ────────────────────────────────────────────────────────────────
function MenuTab({ showToast }) {
  const [menuItems, setMenuItems]           = useState([])
  const [editItem, setEditItem]             = useState(null) // null=closed, {}=new, item=edit
  const [search, setSearch]                 = useState('')
  const [categoryFilter, setCategoryFilter] = useState('ALL')
  const [statusFilter, setStatusFilter]     = useState('ALL') // 'ALL' | 'available' | 'hidden'
  const [sortBy, setSortBy]                 = useState('default') // 'default' | 'name_asc' | 'name_desc' | 'price_asc' | 'price_desc' | 'addons_desc'

  useEffect(() => {
    const q = query(collection(db, 'menuItems'), orderBy('category'), orderBy('name'))
    const unsub = onSnapshot(q,
      snap => setMenuItems(snap.docs.map(d => ({ ...d.data(), id: d.id }))),
      () => {
        // composite index not ready yet  -  fall back to unordered query
        const q2 = collection(db, 'menuItems')
        onSnapshot(q2, snap => setMenuItems(snap.docs.map(d => ({ ...d.data(), id: d.id }))))
      }
    )
    return unsub
  }, [])

  const toggleAvailable = (item) =>
    updateDoc(doc(db, 'menuItems', item.id), { available: !item.available }).catch(() => {})

  const handleDelete = async (id) => {
    if (!confirm('ลบเมนูนี้?')) return
    await deleteDoc(doc(db, 'menuItems', id)).catch(() => {})
    showToast('ลบแล้ว')
  }

  const MENU_CATEGORY_ORDER = [
    'ของว่าง',
    'เครื่องดื่มแช่เย็น',
    'เครื่องดื่มชง',
    'ม็อกเทล',
    'กาแฟ',
    'ของหวาน',
    'อาหารจานเดียว',
    'กับข้าว',
    'แอลกอฮอล์',
    'อาหาร',
    'เครื่องดื่ม',
    'เพิ่มเติม',
  ]

  const sortMenuCategories = (cats) => {
    const getCatRank = (c) => {
      const norm = c === 'อาหารจานเดี่ยว' ? 'อาหารจานเดียว' : c
      const idx = MENU_CATEGORY_ORDER.indexOf(norm)
      return idx !== -1 ? idx : 999
    }
    return [...cats].sort((a, b) => {
      const rankA = getCatRank(a)
      const rankB = getCatRank(b)
      if (rankA !== rankB) return rankA - rankB
      return a.localeCompare(b, 'th')
    })
  }

  // Statistical counters & categories
  const allCategories = useMemo(() => {
    const cats = Array.from(new Set(menuItems.map(m => m.category || 'อื่นๆ'))).filter(Boolean)
    return sortMenuCategories(cats)
  }, [menuItems])

  const categoryCounts = useMemo(() => {
    const map = {}
    menuItems.forEach(m => {
      const cat = m.category || 'อื่นๆ'
      map[cat] = (map[cat] || 0) + 1
    })
    return map
  }, [menuItems])

  const availableCount = useMemo(() => menuItems.filter(m => m.available !== false).length, [menuItems])
  const hiddenCount    = useMemo(() => menuItems.filter(m => m.available === false).length, [menuItems])

  // Filter & Sort
  const { filteredItems, grouped } = useMemo(() => {
    const q = search.trim().toLowerCase()

    const matched = menuItems.filter(item => {
      // 1. Search Query
      if (q) {
        const name      = (item.name || '').toLowerCase()
        const cat       = (item.category || '').toLowerCase()
        const price     = String(item.price ?? '')
        const addonsStr = (item.addons || []).map(a => typeof a === 'object' ? a.name : a).join(' ').toLowerCase()

        const match =
          name.includes(q) ||
          cat.includes(q) ||
          price.includes(q) ||
          addonsStr.includes(q)

        if (!match) return false
      }

      // 2. Category Filter
      if (categoryFilter !== 'ALL') {
        const itemCat = item.category || 'อื่นๆ'
        if (itemCat !== categoryFilter) return false
      }

      // 3. Status Filter
      if (statusFilter === 'available' && item.available === false) return false
      if (statusFilter === 'hidden' && item.available !== false) return false

      return true
    })

    // Sort items
    const sorted = [...matched].sort((a, b) => {
      const nameA  = (a.name || '').toLowerCase()
      const nameB  = (b.name || '').toLowerCase()
      const priceA = Number(a.price) || 0
      const priceB = Number(b.price) || 0
      const addA   = a.addons?.length || 0
      const addB   = b.addons?.length || 0
      const catA   = (a.category || 'อื่นๆ').toLowerCase()
      const catB   = (b.category || 'อื่นๆ').toLowerCase()

      if (sortBy === 'name_asc') {
        return nameA.localeCompare(nameB, 'th')
      }
      if (sortBy === 'name_desc') {
        return nameB.localeCompare(nameA, 'th')
      }
      if (sortBy === 'price_asc') {
        return priceA - priceB || nameA.localeCompare(nameB, 'th')
      }
      if (sortBy === 'price_desc') {
        return priceB - priceA || nameA.localeCompare(nameB, 'th')
      }
      if (sortBy === 'addons_desc') {
        return addB - addA || nameA.localeCompare(nameB, 'th')
      }

      // 'default': Category then Name
      const getCatRank = (c) => {
        const norm = c === 'อาหารจานเดี่ยว' ? 'อาหารจานเดียว' : c
        const idx = MENU_CATEGORY_ORDER.indexOf(norm)
        return idx !== -1 ? idx : 999
      }
      const rankA = getCatRank(catA)
      const rankB = getCatRank(catB)
      if (rankA !== rankB) return rankA - rankB
      const catComp = catA.localeCompare(catB, 'th')
      if (catComp !== 0) return catComp
      return nameA.localeCompare(nameB, 'th')
    })

    // Group sorted items by category
    const rawGroups = sorted.reduce((g, item) => {
      const cat = item.category || 'อื่นๆ'
      if (!g[cat]) g[cat] = []
      g[cat].push(item)
      return g
    }, {})

    const sortedCats = sortMenuCategories(Object.keys(rawGroups))
    const groupMap = {}
    sortedCats.forEach(cat => {
      groupMap[cat] = rawGroups[cat]
    })

    return {
      filteredItems: sorted,
      grouped: groupMap,
    }
  }, [menuItems, search, categoryFilter, statusFilter, sortBy])

  const isFiltered = !!search || categoryFilter !== 'ALL' || statusFilter !== 'ALL' || sortBy !== 'default'
  const handleResetFilters = () => {
    setSearch('')
    setCategoryFilter('ALL')
    setStatusFilter('ALL')
    setSortBy('default')
  }

  return (
    <div>
      {/* ── Top Bar: Title & Add Menu Button ── */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16, flexWrap: 'wrap', gap: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <div style={{
            width: 38,
            height: 38,
            borderRadius: 10,
            background: 'rgba(239, 68, 68, 0.1)',
            color: 'var(--crimson-500)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: 16,
          }}>
            <i className="fas fa-utensils" />
          </div>
          <div>
            <div style={{ fontSize: 16, fontWeight: 800, color: '#0f172a' }}>
              รายการเมนูอาหาร ({menuItems.length})
            </div>
            <div style={{ fontSize: 12, color: '#64748b' }}>
              พร้อมเสิร์ฟ {availableCount} รายการ · ปิดขาย {hiddenCount} รายการ
            </div>
          </div>
        </div>

        <button className="adm-btn-red" onClick={() => setEditItem({})}>
          <i className="fas fa-plus" /> เพิ่มเมนูใหม่
        </button>
      </div>

      {/* ── Search & Filter Controls Card ── */}
      <div className="adm-card" style={{ padding: 16, marginBottom: 16, background: '#ffffff', borderRadius: 14, border: '1px solid #e2e8f0' }}>
        {/* Row 1: Search Box + Select Dropdowns */}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
          {/* Search Input with Icon and Clear button */}
          <div style={{ position: 'relative', flex: '1 1 240px', minWidth: 220 }}>
            <i className="fas fa-search" style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', color: '#94a3b8', fontSize: 13 }} />
            <input
              type="text"
              className="adm-input"
              placeholder="ค้นหาชื่อเมนู, หมวดหมู่, ราคา, ท็อปปิ้ง..."
              value={search}
              onChange={e => setSearch(e.target.value)}
              style={{
                paddingLeft: 34,
                paddingRight: search ? 32 : 12,
                width: '100%',
                boxSizing: 'border-box',
                height: 38,
                borderRadius: 10,
                fontSize: 13,
                border: '1px solid #cbd5e1',
              }}
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch('')}
                title="ล้างข้อความค้นหา"
                style={{
                  position: 'absolute',
                  right: 8,
                  top: '50%',
                  transform: 'translateY(-50%)',
                  background: 'none',
                  border: 'none',
                  color: '#94a3b8',
                  cursor: 'pointer',
                  padding: 4,
                }}
              >
                <i className="fas fa-times" />
              </button>
            )}
          </div>

          {/* Category Dropdown */}
          <select
            className="adm-input"
            style={{ width: 'auto', minWidth: 140, height: 38, fontSize: 13, cursor: 'pointer', borderRadius: 10, border: '1px solid #cbd5e1' }}
            value={categoryFilter}
            onChange={e => setCategoryFilter(e.target.value)}
          >
            <option value="ALL">ทุกหมวดหมู่ ({menuItems.length})</option>
            {allCategories.map(cat => (
              <option key={cat} value={cat}>
                {cat} ({categoryCounts[cat] || 0})
              </option>
            ))}
          </select>

          {/* Status Dropdown */}
          <select
            className="adm-input"
            style={{ width: 'auto', minWidth: 140, height: 38, fontSize: 13, cursor: 'pointer', borderRadius: 10, border: '1px solid #cbd5e1' }}
            value={statusFilter}
            onChange={e => setStatusFilter(e.target.value)}
          >
            <option value="ALL">ทุกสถานะ</option>
            <option value="available">พร้อมเสิร์ฟ / เปิดขาย ({availableCount})</option>
            <option value="hidden">ปิดขายชั่วคราว ({hiddenCount})</option>
          </select>

          {/* Sort Dropdown */}
          <select
            className="adm-input"
            style={{ width: 'auto', minWidth: 140, height: 38, fontSize: 13, cursor: 'pointer', borderRadius: 10, border: '1px solid #cbd5e1' }}
            value={sortBy}
            onChange={e => setSortBy(e.target.value)}
          >
            <option value="default">เรียง: หมวดหมู่ &gt; ชื่อ</option>
            <option value="name_asc">ชื่อ (ก-ฮ / A-Z)</option>
            <option value="name_desc">ชื่อ (ฮ-ก / Z-A)</option>
            <option value="price_asc">ราคา (น้อย ไป มาก)</option>
            <option value="price_desc">ราคา (มาก ไป น้อย)</option>
            <option value="addons_desc">มี Add-on มากสุด</option>
          </select>
        </div>

        {/* Row 2: Quick Filter Pills & Result Stats */}
        <div style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 8,
          marginTop: 10,
          padding: '8px 12px',
          background: '#f8fafc',
          borderRadius: 10,
          border: '1px solid #e2e8f0',
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 11, fontWeight: 700, color: '#64748b', textTransform: 'uppercase' }}>ทางลัด:</span>
            <button
              type="button"
              onClick={() => { setCategoryFilter('ALL'); setStatusFilter('ALL') }}
              style={{
                padding: '3px 10px',
                borderRadius: 16,
                fontSize: 12,
                fontWeight: 600,
                cursor: 'pointer',
                border: '1px solid',
                borderColor: categoryFilter === 'ALL' && statusFilter === 'ALL' ? 'var(--red, #e11d48)' : '#cbd5e1',
                background: categoryFilter === 'ALL' && statusFilter === 'ALL' ? 'var(--red, #e11d48)' : '#ffffff',
                color: categoryFilter === 'ALL' && statusFilter === 'ALL' ? '#ffffff' : '#475569',
                transition: 'all 0.15s ease',
              }}
            >
              ทั้งหมด ({menuItems.length})
            </button>
            <button
              type="button"
              onClick={() => setStatusFilter(statusFilter === 'available' ? 'ALL' : 'available')}
              style={{
                padding: '3px 10px',
                borderRadius: 16,
                fontSize: 12,
                fontWeight: 600,
                cursor: 'pointer',
                border: '1px solid',
                borderColor: statusFilter === 'available' ? '#059669' : '#cbd5e1',
                background: statusFilter === 'available' ? '#d1fae5' : '#ffffff',
                color: statusFilter === 'available' ? '#065f46' : '#475569',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                transition: 'all 0.15s ease',
              }}
            >
              <i className="fas fa-check-circle" /> พร้อมเสิร์ฟ ({availableCount})
            </button>
            <button
              type="button"
              onClick={() => setStatusFilter(statusFilter === 'hidden' ? 'ALL' : 'hidden')}
              style={{
                padding: '3px 10px',
                borderRadius: 16,
                fontSize: 12,
                fontWeight: 600,
                cursor: 'pointer',
                border: '1px solid',
                borderColor: statusFilter === 'hidden' ? '#dc2626' : '#cbd5e1',
                background: statusFilter === 'hidden' ? '#fee2e2' : '#ffffff',
                color: statusFilter === 'hidden' ? '#991b1b' : '#475569',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                transition: 'all 0.15s ease',
              }}
            >
              <i className="fas fa-eye-slash" /> ปิดขาย ({hiddenCount})
            </button>
            {allCategories.map(cat => {
              const isSel = categoryFilter === cat
              return (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setCategoryFilter(isSel ? 'ALL' : cat)}
                  style={{
                    padding: '3px 10px',
                    borderRadius: 16,
                    fontSize: 12,
                    fontWeight: 600,
                    cursor: 'pointer',
                    border: '1px solid',
                    borderColor: isSel ? '#2563eb' : '#cbd5e1',
                    background: isSel ? '#dbeafe' : '#ffffff',
                    color: isSel ? '#1e40af' : '#475569',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    transition: 'all 0.15s ease',
                  }}
                >
                  <i className="fas fa-tag" /> {cat} ({categoryCounts[cat] || 0})
                </button>
              )
            })}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{ fontSize: 12, color: '#64748b', fontWeight: 600 }}>
              แสดง <strong>{filteredItems.length}</strong> จาก {menuItems.length} เมนู
            </span>
            {isFiltered && (
              <button
                type="button"
                onClick={handleResetFilters}
                style={{
                  border: 'none',
                  background: 'none',
                  color: 'var(--crimson-500, #e11d48)',
                  fontSize: 12,
                  fontWeight: 700,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  padding: '2px 6px',
                  borderRadius: 4,
                }}
              >
                <i className="fas fa-rotate-left" /> ล้างตัวกรอง
              </button>
            )}
          </div>
        </div>
      </div>

      {/* ── Menu List Grouped by Category ── */}
      {Object.entries(grouped).map(([cat, items]) => (
        <div key={cat} className="adm-card" style={{ marginBottom: 16, borderRadius: 14, border: '1px solid #e2e8f0', background: '#ffffff' }}>
          <div className="adm-card-title" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 15, fontWeight: 800, color: '#0f172a', marginBottom: 14 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <i className="fas fa-tag" style={{ color: 'var(--crimson-500)' }} />
              <span>{cat}</span>
            </div>
            <span style={{ background: '#f1f5f9', color: '#475569', fontSize: 11, fontWeight: 700, padding: '2px 8px', borderRadius: 20 }}>
              {items.length} เมนู
            </span>
          </div>

          {items.map(item => (
            <div key={item.id} className="adm-list-row" style={{ padding: '10px 0', borderBottom: '1px solid #f1f5f9' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, flex: 1, minWidth: 0 }}>
                {(item.imageUrl || item.image)
                  ? <img src={item.imageUrl || item.image} alt="" className="menu-list-img" style={{ width: 44, height: 44, borderRadius: 8, objectFit: 'cover', flexShrink: 0 }} />
                  : <div className="menu-list-img-ph" style={{ width: 44, height: 44, borderRadius: 8, background: '#f1f5f9', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#94a3b8', fontSize: 18, flexShrink: 0 }}><i className="fas fa-utensils" /></div>
                }
                <div className="adm-list-info" style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <span className="adm-list-name" style={{ fontWeight: 700, fontSize: 14, color: item.available ? '#0f172a' : '#94a3b8', textDecoration: item.available ? 'none' : 'line-through' }}>
                      {item.name}
                    </span>
                    {!item.available && (
                      <span style={{ background: '#fee2e2', color: '#991b1b', fontSize: 10, fontWeight: 700, padding: '1px 6px', borderRadius: 4, display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                        <i className="fas fa-eye-slash" style={{ fontSize: 9 }} /> ปิดขาย
                      </span>
                    )}
                  </div>
                  <div className="adm-list-sub" style={{ fontSize: 12, color: '#64748b', marginTop: 2 }}>
                    <strong style={{ color: 'var(--crimson-500)', fontSize: 13 }}>฿{item.price}</strong>
                    {item.addons?.length > 0 && (
                      <span style={{ marginLeft: 8, color: '#7c3aed', background: '#f5f3ff', padding: '1px 7px', borderRadius: 10, fontSize: 11, fontWeight: 600 }}>
                        +{item.addons.length} add-on
                      </span>
                    )}
                  </div>
                </div>
              </div>

              <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                <button
                  type="button"
                  className="adm-btn-sm"
                  onClick={() => setEditItem(item)}
                  title="แก้ไขเมนู"
                  style={{ width: 34, height: 34, borderRadius: 8, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                >
                  <i className="fas fa-pen" />
                </button>
                <button
                  type="button"
                  className="adm-btn-sm"
                  style={{
                    width: 34,
                    height: 34,
                    borderRadius: 8,
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    background: item.available ? 'rgba(16, 185, 129, 0.12)' : 'rgba(100, 116, 139, 0.12)',
                    color: item.available ? '#059669' : '#64748b',
                  }}
                  onClick={() => toggleAvailable(item)}
                  title={item.available ? 'คลิกเพื่อปิดขาย' : 'คลิกเพื่อเปิดขาย'}
                >
                  <i className={`fas ${item.available ? 'fa-eye' : 'fa-eye-slash'}`} />
                </button>
                <button
                  type="button"
                  className="adm-btn-sm"
                  style={{
                    width: 34,
                    height: 34,
                    borderRadius: 8,
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    background: 'rgba(239, 68, 68, 0.1)',
                    color: 'var(--crimson-500)',
                  }}
                  onClick={() => handleDelete(item.id)}
                  title="ลบเมนู"
                >
                  <i className="fas fa-trash" />
                </button>
              </div>
            </div>
          ))}
        </div>
      ))}

      {/* ── Empty State ── */}
      {filteredItems.length === 0 && (
        <div style={{
          textAlign: 'center',
          padding: '48px 20px',
          background: '#ffffff',
          borderRadius: 16,
          border: '1px dashed #cbd5e1',
          margin: '16px 0',
        }}>
          <div style={{
            width: 44,
            height: 44,
            borderRadius: '50%',
            background: '#f1f5f9',
            color: '#94a3b8',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            margin: '0 auto 10px',
            fontSize: 18,
          }}>
            <i className="fas fa-utensils" />
          </div>
          <div style={{ fontWeight: 700, fontSize: 15, color: '#1e293b', marginBottom: 4 }}>
            {menuItems.length === 0 ? 'ยังไม่มีเมนูอาหาร' : 'ไม่พบเมนูที่ตรงกับเงื่อนไขการค้นหา'}
          </div>
          <div style={{ fontSize: 12, color: '#64748b', marginBottom: 14 }}>
            {menuItems.length === 0 ? 'กด "เพิ่มเมนูใหม่" เพื่อเริ่มสร้างเมนูแรก' : 'ลองค้นหาด้วยคำอื่น หรือคลิกล้างตัวกรองทั้งหมด'}
          </div>
          {isFiltered && (
            <button
              type="button"
              onClick={handleResetFilters}
              className="adm-btn-red"
              style={{ fontSize: 12, padding: '6px 16px', borderRadius: 8 }}
            >
              <i className="fas fa-rotate-left" /> ล้างตัวกรองทั้งหมด
            </button>
          )}
        </div>
      )}

      {editItem !== null && (
        <MenuEditModal item={editItem?.id ? editItem : null} onClose={() => setEditItem(null)} showToast={showToast} />
      )}
    </div>
  )
}

// ─── Payment Settings Tab ────────────────────────────────────────────────────
function PaymentTab({ showToast }) {
  const [phone, setPhone] = useState('')
  const [accountName, setAccountName] = useState('')
  const [bankName, setBankName] = useState('')

  const [depositPhone, setDepositPhone] = useState('')
  const [depositAccountName, setDepositAccountName] = useState('')
  const [depositBankName, setDepositBankName] = useState('')

  const [easySlipApiKey, setEasySlipApiKey] = useState('')
  const [saving, setSaving] = useState(false)
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    getDoc(doc(db, 'settings', 'payment')).then(snap => {
      if (snap.exists()) {
        const d = snap.data()
        setPhone(d.promptPayPhone || '')
        setAccountName(d.paymentAccountName || '')
        setBankName(d.paymentBankName || '')
        setDepositPhone(d.depositPromptPayPhone || '')
        setDepositAccountName(d.depositAccountName || '')
        setDepositBankName(d.depositBankName || '')
        setEasySlipApiKey(d.easySlipApiKey || '')
      }
      setLoaded(true)
    })
  }, [])

  const save = async () => {
    setSaving(true)
    try {
      await setDoc(doc(db, 'settings', 'payment'), {
        promptPayPhone: phone.trim(),
        paymentAccountName: accountName.trim(),
        paymentBankName: bankName.trim(),
        depositPromptPayPhone: depositPhone.trim(),
        depositAccountName: depositAccountName.trim(),
        depositBankName: depositBankName.trim(),
        easySlipApiKey: easySlipApiKey.trim(),
        updatedAt: serverTimestamp(),
      })
      showToast('บันทึกสำเร็จ')
    } catch { showToast('บันทึกล้มเหลว', 'error') }
    finally { setSaving(false) }
  }

  if (!loaded) return <div className="adm-loading"><div className="spinner" /></div>

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      {/* ── บัญชีจ่ายเงินหน้าร้าน / ค่าบิล (POS & สั่งอาหาร) ── */}
      <div className="adm-card">
        <div className="adm-card-title">
          <i className="fas fa-cash-register" style={{ color: '#06c755' }} /> บัญชีจ่ายเงิน / ชำระบิล (POS & สั่งอาหารที่ร้าน)
        </div>
        <div className="adm-hint" style={{ marginTop: 4, marginBottom: 12 }}>
          ใช้สำหรับสร้าง QR Code ในหน้า POS และหน้าสั่งอาหารของลูกค้าสำหรับชำระเงินค่าอาหาร/เกม/ปิดบิล
        </div>

        <div className="adm-field">
          <label className="adm-label">เบอร์โทรศัพท์ หรือ เลขบัตร/เลขนิติบุคคล (PromptPay)</label>
          <input
            className="adm-input"
            placeholder="เช่น 0812345678 หรือ 01055xxxxxxxx"
            value={phone}
            onChange={e => setPhone(e.target.value)}
          />
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12, marginTop: 12 }}>
          <div className="adm-field">
            <label className="adm-label">ชื่อบัญชี (แสดงใต้ QR Code)</label>
            <input
              className="adm-input"
              placeholder="เช่น บจก. โซฟัน คลับ"
              value={accountName}
              onChange={e => setAccountName(e.target.value)}
            />
          </div>
          <div className="adm-field">
            <label className="adm-label">ธนาคาร (แสดงใต้ QR Code)</label>
            <input
              className="adm-input"
              placeholder="เช่น ธ.กสิกรไทย / พร้อมเพย์"
              value={bankName}
              onChange={e => setBankName(e.target.value)}
            />
          </div>
        </div>
      </div>

      {/* ── บัญชีโอนมัดจำ (ระบบจองห้อง Booking) ── */}
      <div className="adm-card">
        <div className="adm-card-title">
          <i className="fas fa-calendar-check" style={{ color: '#c62419' }} /> บัญชีโอนมัดจำ (สำหรับระบบจองห้องสืบคดี)
        </div>
        <div className="adm-hint" style={{ marginTop: 4, marginBottom: 12 }}>
          ใช้สำหรับสร้าง QR Code ในหน้าระบบจองห้อง (Booking) ให้ลูกค้าสแกนโอนเงินมัดจำเปิดตี้ (หากเว้นว่างไว้ จะใช้บัญชีจ่ายเงินหลักด้านบน)
        </div>

        <div className="adm-field">
          <label className="adm-label">เบอร์โทรศัพท์ หรือ เลขบัตร/เลขนิติบุคคล สำหรับมัดจำ (PromptPay)</label>
          <input
            className="adm-input"
            placeholder="เช่น 0898765432 (เว้นว่างเพื่อใช้บัญชีเดียวกับข้างบน)"
            value={depositPhone}
            onChange={e => setDepositPhone(e.target.value)}
          />
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12, marginTop: 12 }}>
          <div className="adm-field">
            <label className="adm-label">ชื่อบัญชีมัดจำ (แสดงใต้ QR Code)</label>
            <input
              className="adm-input"
              placeholder="เช่น บจก. โซฟัน มัดจำ"
              value={depositAccountName}
              onChange={e => setDepositAccountName(e.target.value)}
            />
          </div>
          <div className="adm-field">
            <label className="adm-label">ธนาคารมัดจำ (แสดงใต้ QR Code)</label>
            <input
              className="adm-input"
              placeholder="เช่น ธ.ไทยพาณิชย์ / พร้อมเพย์"
              value={depositBankName}
              onChange={e => setDepositBankName(e.target.value)}
            />
          </div>
        </div>
      </div>

      {/* ── EasySlip ตรวจสลิปอัตโนมัติ ── */}
      <div className="adm-card">
        <div className="adm-card-title">
          <i className="fas fa-bolt" style={{ color: '#f59e0b' }} /> ตรวจสลิปอัตโนมัติ (EasySlip API)
        </div>
        <div className="adm-field" style={{ marginTop: 12 }}>
          <label className="adm-label">EasySlip API Key</label>
          <input
            className="adm-input"
            type="password"
            placeholder="ใส่ API Key จาก developer.easyslip.com"
            value={easySlipApiKey}
            onChange={e => setEasySlipApiKey(e.target.value)}
          />
          <div className="adm-hint" style={{ marginTop: 6 }}>
            ถ้าใส่ API Key ระบบจะตรวจสลิปอัตโนมัติสำหรับทั้งสองบัญชี (ทั้งมัดจำและชำระเงิน)  -  ถ้าไม่ใส่ ลูกค้าส่งสลิปแล้วรอแอดมินยืนยันเอง
          </div>
        </div>
      </div>

      <button className="adm-btn-red" style={{ width: '100%', padding: 14 }} onClick={save} disabled={saving}>
        {saving ? <span className="spinner-sm" /> : <><i className="fas fa-save" /> บันทึกการตั้งค่าทั้งหมด</>}
      </button>
    </div>
  )
}

// ─── Receipt & Slip Settings Tab ("แก้ไขบิล") ──────────────────────────────────
function ReceiptSettingsTab({ showToast }) {
  const [settings, setSettings] = useState(DEFAULT_RECEIPT_SETTINGS)
  const [activeSubTab, setActiveSubTab] = useState('payment') // 'payment' | 'orderIn' | 'company'
  const [previewMode, setPreviewMode] = useState('payment')   // 'payment' | 'orderIn'
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    getDoc(doc(db, 'settings', 'receipt'))
      .then(snap => {
        if (snap.exists()) {
          const data = snap.data()
          setSettings({
            ...DEFAULT_RECEIPT_SETTINGS,
            ...data,
            paymentSlip: { ...DEFAULT_RECEIPT_SETTINGS.paymentSlip, ...(data.paymentSlip || {}) },
            orderIn: { ...DEFAULT_RECEIPT_SETTINGS.orderIn, ...(data.orderIn || {}) },
          })
        }
      })
      .catch(e => console.warn('Load receipt settings error:', e))
      .finally(() => setLoading(false))
  }, [])

  const updatePayment = (k, v) => {
    setSettings(prev => ({
      ...prev,
      paymentSlip: { ...prev.paymentSlip, [k]: v }
    }))
  }

  const updateOrderIn = (k, v) => {
    setSettings(prev => ({
      ...prev,
      orderIn: { ...prev.orderIn, [k]: v }
    }))
  }

  const updateCompany = (k, v) => {
    setSettings(prev => ({
      ...prev,
      [k]: v
    }))
  }

  const handleSave = async () => {
    setSaving(true)
    try {
      await setDoc(doc(db, 'settings', 'receipt'), {
        ...settings,
        updatedAt: serverTimestamp(),
      })
      showToast('บันทึกการตั้งค่าบิลสำเร็จ')
    } catch (err) {
      console.error('Save receipt settings error:', err)
      showToast('บันทึกล้มเหลว: ' + err.message, 'error')
    } finally {
      setSaving(false)
    }
  }

  const handleReset = () => {
    if (!window.confirm('คุณต้องการรีเซ็ตการตั้งค่าบิลและสลีปทั้งหมดกลับเป็นค่าเริ่มต้นใช่หรือไม่?')) return
    setSettings(DEFAULT_RECEIPT_SETTINGS)
    showToast('รีเซ็ตเป็นค่าเริ่มต้นแล้ว (อย่าลืมกดบันทึก)')
  }

  const handlePrintTest = () => {
    const now = new Date()
    let html = ''
    if (previewMode === 'payment') {
      html = buildSlipHTML({
        serial: 42,
        members: [{ name: 'คุณวิน' }, { name: 'คุณเต้ย' }, { name: 'คุณพลอย' }, { name: 'คุณนก' }],
        room: 'VIP 2',
        scriptTitle: 'พันธสัญญาปีศาจ',
        gameUnitPrice: 400,
        gameTotal: 1600,
        foodItems: [
          { name: 'เกี๊ยวซ่าทอด', qty: 2, price: 99, addons: [{ name: 'ชีส' }] },
          { name: 'โค้กซีโร่', qty: 4, price: 35 },
          { name: 'เฟรนช์ฟรายส์', qty: 1, price: 89, addons: [{ name: 'ซอสทรัฟเฟิล' }] },
        ],
        discount: { applied: 100, type: 'baht', value: 100 },
        grandTotal: 1827,
        openAt: new Date(now.getTime() - 7200000),
        printAt: now,
        printCount: 1,
      }, settings)
    } else {
      html = buildKitchenTicketHTML([
        { name: 'เกี๊ยวซ่าทอด', qty: 2, price: 99, totalPrice: 198, orderedBy: { name: 'คุณวิน' }, addons: [{ name: 'ชีส', price: 20 }] },
        { name: 'เฟรนช์ฟรายส์', qty: 1, price: 89, totalPrice: 89, orderedBy: { name: 'คุณเต้ย' }, addons: [{ name: 'ซอสทรัฟเฟิล', price: 25 }] },
        { name: 'โค้กซีโร่', qty: 4, price: 35, totalPrice: 140, orderedBy: { name: 'คุณพลอย' } },
      ], {
        room: 'VIP 2',
        members: [1, 2, 3, 4],
      }, now, false, settings)
    }

    const win = window.open('', '_blank', 'width=420,height=800,scrollbars=yes')
    if (win) {
      win.document.write(html)
      win.document.close()
      setTimeout(() => { win.focus(); win.print() }, 300)
    }
  }

  if (loading) return <div className="adm-loading"><div className="spinner" /></div>

  const ps = settings.paymentSlip || DEFAULT_RECEIPT_SETTINGS.paymentSlip
  const oi = settings.orderIn || DEFAULT_RECEIPT_SETTINGS.orderIn

  return (
    <div className="adm-bill-editor-root">
      {/* ── Top Bar with Actions ── */}
      <div className="adm-bill-topbar">
        <div>
          <h3 className="adm-bill-top-title">
            <i className="fas fa-file-invoice-dollar" style={{ color: 'var(--crimson-500)', marginRight: 8 }} />
            ตั้งค่าแก้ไขบิล & สลีป (Receipt & Slip Editor)
          </h3>
          <p className="adm-bill-top-sub">
            ปรับแต่งฟอนต์ ขนาดตัวอักษร ความหนา รูปแบบกระดาษ และรายละเอียดในบิลชำระเงิน หรือ Order In เข้าครัว
          </p>
        </div>
        <div className="adm-bill-top-actions">
          <button className="adm-btn-outline" onClick={handlePrintTest} title="ทดสอบพิมพ์ออกทางเครื่องพิมพ์จริง">
            <i className="fas fa-print" /> ทดสอบพิมพ์
          </button>
          <button className="adm-btn-outline" onClick={handleReset} title="คืนค่าเริ่มต้น">
            <i className="fas fa-undo" /> ค่าเริ่มต้น
          </button>
          <button className="adm-btn-red" onClick={handleSave} disabled={saving}>
            {saving ? <span className="spinner-sm" /> : <><i className="fas fa-save" /> บันทึกการตั้งค่า</>}
          </button>
        </div>
      </div>

      {/* ── Main Two-Column Layout ── */}
      <div className="adm-bill-layout">

        {/* ── LEFT COLUMN: Configuration Controls ── */}
        <div className="adm-bill-controls-col">
          {/* Sub Tab Switcher */}
          <div className="adm-bill-tabs">
            <button
              className={`adm-bill-tab${activeSubTab === 'payment' ? ' active' : ''}`}
              onClick={() => { setActiveSubTab('payment'); setPreviewMode('payment') }}
            >
              <i className="fas fa-receipt" /> ใบสลีปชำระเงิน
            </button>
            <button
              className={`adm-bill-tab${activeSubTab === 'orderIn' ? ' active' : ''}`}
              onClick={() => { setActiveSubTab('orderIn'); setPreviewMode('orderIn') }}
            >
              <i className="fas fa-utensils" /> Order In (ครัว/บาร์)
            </button>
            <button
              className={`adm-bill-tab${activeSubTab === 'company' ? ' active' : ''}`}
              onClick={() => setActiveSubTab('company')}
            >
              <i className="fas fa-store" /> ข้อมูลร้าน & ท้ายบิล
            </button>
          </div>

          {/* TAB 1: Payment Slip Settings */}
          {activeSubTab === 'payment' && (
            <div className="adm-card">
              <div className="adm-card-header">
                <div className="adm-card-title"><i className="fas fa-font" style={{ color: '#f59e0b' }} /> รูปแบบตัวอักษร & กระดาษ (Payment Slip)</div>
              </div>

              {/* Paper Width */}
              <div className="adm-field">
                <label className="adm-label">ขนาดหน้ากระดาษ (Paper Width)</label>
                <div className="adm-pills-row">
                  {PAPER_WIDTHS.map(pw => (
                    <button
                      key={pw.id}
                      type="button"
                      className={`adm-pill-btn${ps.paperWidth === pw.id ? ' active' : ''}`}
                      onClick={() => updatePayment('paperWidth', pw.id)}
                    >
                      {pw.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Font Family */}
              <div className="adm-field">
                <label className="adm-label">ฟอนต์ตัวอักษร (Font Family)</label>
                <select
                  className="adm-input"
                  value={ps.fontFamily}
                  onChange={e => updatePayment('fontFamily', e.target.value)}
                >
                  {AVAILABLE_FONTS.map(f => (
                    <option key={f.value} value={f.value}>{f.label}</option>
                  ))}
                </select>
              </div>

              {/* Font Sizes */}
              <div className="adm-grid-2">
                <div className="adm-field">
                  <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
                    <label className="adm-label">ขนาดตัวอักษรทั่วไป</label>
                    <span className="adm-badge-num">{ps.fontSize} px</span>
                  </div>
                  <input
                    type="range"
                    min="10"
                    max="18"
                    step="1"
                    className="adm-range-slider"
                    value={ps.fontSize}
                    onChange={e => updatePayment('fontSize', Number(e.target.value))}
                  />
                  <div className="adm-slider-hints"><span>10px</span><span>14px</span><span>18px</span></div>
                </div>

                <div className="adm-field">
                  <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
                    <label className="adm-label">ขนาดตัวอักษรหัวบิล</label>
                    <span className="adm-badge-num">{ps.headerFontSize} px</span>
                  </div>
                  <input
                    type="range"
                    min="12"
                    max="24"
                    step="1"
                    className="adm-range-slider"
                    value={ps.headerFontSize}
                    onChange={e => updatePayment('headerFontSize', Number(e.target.value))}
                  />
                  <div className="adm-slider-hints"><span>12px</span><span>18px</span><span>24px</span></div>
                </div>
              </div>

              {/* Font Weight */}
              <div className="adm-field">
                <label className="adm-label">ความหนาตัวอักษร (Font Weight)</label>
                <div className="adm-pills-row">
                  {FONT_WEIGHTS.map(fw => (
                    <button
                      key={fw.id}
                      type="button"
                      className={`adm-pill-btn${ps.fontWeight === fw.id ? ' active' : ''}`}
                      onClick={() => updatePayment('fontWeight', fw.id)}
                    >
                      {fw.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Line Spacing & Header Alignment */}
              <div className="adm-grid-2">
                <div className="adm-field">
                  <label className="adm-label">ระยะห่างบรรทัด (Line Height)</label>
                  <div className="adm-pills-row">
                    {[
                      { id: 1.15, label: 'กระชับ (1.15)' },
                      { id: 1.3, label: 'ปกติ (1.3)' },
                      { id: 1.5, label: 'โปร่ง (1.5)' },
                    ].map(lh => (
                      <button
                        key={lh.id}
                        type="button"
                        className={`adm-pill-btn${ps.lineHeight === lh.id ? ' active' : ''}`}
                        onClick={() => updatePayment('lineHeight', lh.id)}
                      >
                        {lh.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="adm-field">
                  <label className="adm-label">จัดกึ่งกลางหัวบิล (Header Align)</label>
                  <div className="adm-pills-row">
                    <button
                      type="button"
                      className={`adm-pill-btn${ps.headerAlign === 'center' ? ' active' : ''}`}
                      onClick={() => updatePayment('headerAlign', 'center')}
                    >
                      <i className="fas fa-align-center" /> กึ่งกลาง
                    </button>
                    <button
                      type="button"
                      className={`adm-pill-btn${ps.headerAlign === 'left' ? ' active' : ''}`}
                      onClick={() => updatePayment('headerAlign', 'left')}
                    >
                      <i className="fas fa-align-left" /> ชิดซ้าย
                    </button>
                  </div>
                </div>
              </div>

              {/* Separator Style */}
              <div className="adm-field">
                <label className="adm-label">รูปแบบเส้นคั่น (Separator Style)</label>
                <select
                  className="adm-input"
                  value={ps.separatorStyle}
                  onChange={e => updatePayment('separatorStyle', e.target.value)}
                >
                  {SEPARATOR_STYLES.map(s => (
                    <option key={s.id} value={s.id}>{s.label}</option>
                  ))}
                </select>
              </div>

              {/* Header Title */}
              <div className="adm-field">
                <label className="adm-label">หัวข้อรายการ (Section Title)</label>
                <input
                  type="text"
                  className="adm-input"
                  value={ps.title || 'ORDER'}
                  onChange={e => updatePayment('title', e.target.value)}
                  placeholder="เช่น ORDER หรือ รายการออเดอร์"
                />
              </div>

              {/* Section: Elements Toggle */}
              <div style={{ marginTop: 24, paddingTop: 16, borderTop: '1px solid var(--border-default)' }}>
                <div className="adm-card-title" style={{ fontSize: 14, marginBottom: 12 }}>
                  <i className="fas fa-toggle-on" style={{ color: '#3b82f6' }} /> แสดง / ซ่อน รายละเอียดในใบสลีป
                </div>

                <div className="adm-toggles-grid">
                  <label className="adm-toggle-label">
                    <input type="checkbox" checked={ps.showCompanyEn} onChange={e => updatePayment('showCompanyEn', e.target.checked)} />
                    <span>ชื่อร้านภาษาอังกฤษ</span>
                  </label>

                  <label className="adm-toggle-label">
                    <input type="checkbox" checked={ps.showCompanyTh} onChange={e => updatePayment('showCompanyTh', e.target.checked)} />
                    <span>ชื่อร้านภาษาไทย</span>
                  </label>

                  <label className="adm-toggle-label">
                    <input type="checkbox" checked={ps.showBranch} onChange={e => updatePayment('showBranch', e.target.checked)} />
                    <span>ชื่อสาขา</span>
                  </label>

                  <label className="adm-toggle-label">
                    <input type="checkbox" checked={ps.showTaxId} onChange={e => updatePayment('showTaxId', e.target.checked)} />
                    <span>เลขประจำตัวผู้เสียภาษี (Tax ID)</span>
                  </label>

                  <label className="adm-toggle-label">
                    <input type="checkbox" checked={ps.showAddress} onChange={e => updatePayment('showAddress', e.target.checked)} />
                    <span>ที่อยู่ร้าน</span>
                  </label>

                  <label className="adm-toggle-label">
                    <input type="checkbox" checked={ps.showPhone} onChange={e => updatePayment('showPhone', e.target.checked)} />
                    <span>เบอร์โทรศัพท์</span>
                  </label>

                  <label className="adm-toggle-label">
                    <input type="checkbox" checked={ps.showWebsite} onChange={e => updatePayment('showWebsite', e.target.checked)} />
                    <span>เว็บไซต์</span>
                  </label>

                  <label className="adm-toggle-label">
                    <input type="checkbox" checked={ps.showSlogan} onChange={e => updatePayment('showSlogan', e.target.checked)} />
                    <span>สโลแกน & คำขอบคุณท้ายบิล</span>
                  </label>

                  <label className="adm-toggle-label">
                    <input type="checkbox" checked={ps.showVat} onChange={e => updatePayment('showVat', e.target.checked)} />
                    <span>แสดงคำนวณภาษี VAT ({ps.vatRate}%)</span>
                  </label>

                  <label className="adm-toggle-label">
                    <input type="checkbox" checked={ps.showRoomGst} onChange={e => updatePayment('showRoomGst', e.target.checked)} />
                    <span>แสดง ROOM & GST</span>
                  </label>

                  <label className="adm-toggle-label">
                    <input type="checkbox" checked={ps.showPaidBadge} onChange={e => updatePayment('showPaidBadge', e.target.checked)} />
                    <span>แสดงป้าย [PAID]</span>
                  </label>

                  <label className="adm-toggle-label">
                    <input type="checkbox" checked={ps.showSerialChk} onChange={e => updatePayment('showSerialChk', e.target.checked)} />
                    <span>แสดง Serial และ CHK</span>
                  </label>

                  <label className="adm-toggle-label">
                    <input type="checkbox" checked={ps.showPrintTimes} onChange={e => updatePayment('showPrintTimes', e.target.checked)} />
                    <span>แสดงจำนวนครั้งที่พิมพ์ (Times of Printing)</span>
                  </label>
                </div>
              </div>
            </div>
          )}

          {/* TAB 2: Order In (Kitchen / Bar) Settings */}
          {activeSubTab === 'orderIn' && (
            <div className="adm-card">
              <div className="adm-card-header">
                <div className="adm-card-title"><i className="fas fa-utensils" style={{ color: '#ef4444' }} /> ตั้งค่าใบแจ้งออเดอร์เข้าครัว/บาร์ (Order In)</div>
              </div>

              {/* Header Title Inputs */}
              <div className="adm-grid-2">
                <div className="adm-field">
                  <label className="adm-label">ข้อความหัวบิล (Header Title)</label>
                  <input
                    type="text"
                    className="adm-input"
                    value={oi.headerTitle || 'ORDER IN'}
                    onChange={e => updateOrderIn('headerTitle', e.target.value)}
                    placeholder="เช่น ORDER IN หรือ ใบสั่งอาหาร"
                  />
                </div>

                <div className="adm-field">
                  <label className="adm-label">ข้อความบรรทัดย่อย (Sub Header)</label>
                  <input
                    type="text"
                    className="adm-input"
                    value={oi.subHeader || ''}
                    onChange={e => updateOrderIn('subHeader', e.target.value)}
                    placeholder="เช่น ครัว & บาร์ หรือ สาขา RCA"
                  />
                </div>
              </div>

              {/* Kitchen Note */}
              <div className="adm-field">
                <label className="adm-label">หมายเหตุพิเศษท้ายบิลครัว (Kitchen Note)</label>
                <input
                  type="text"
                  className="adm-input"
                  value={oi.kitchenNote || ''}
                  onChange={e => updateOrderIn('kitchenNote', e.target.value)}
                  placeholder="เช่น กรุณาทำตามคิว / เสิร์ฟพร้อมกัน"
                />
              </div>

              {/* Paper Width */}
              <div className="adm-field">
                <label className="adm-label">ขนาดหน้ากระดาษ (Paper Width)</label>
                <div className="adm-pills-row">
                  {PAPER_WIDTHS.map(pw => (
                    <button
                      key={pw.id}
                      type="button"
                      className={`adm-pill-btn${oi.paperWidth === pw.id ? ' active' : ''}`}
                      onClick={() => updateOrderIn('paperWidth', pw.id)}
                    >
                      {pw.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Font Family */}
              <div className="adm-field">
                <label className="adm-label">ฟอนต์ตัวอักษร (Font Family)</label>
                <select
                  className="adm-input"
                  value={oi.fontFamily}
                  onChange={e => updateOrderIn('fontFamily', e.target.value)}
                >
                  {AVAILABLE_FONTS.map(f => (
                    <option key={f.value} value={f.value}>{f.label}</option>
                  ))}
                </select>
              </div>

              {/* Font Sizes: Base, Header, and Item (Big for kitchen!) */}
              <div className="adm-grid-3">
                <div className="adm-field">
                  <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
                    <label className="adm-label">ขนาดเนื้อหา</label>
                    <span className="adm-badge-num">{oi.fontSize} px</span>
                  </div>
                  <input
                    type="range"
                    min="10"
                    max="18"
                    step="1"
                    className="adm-range-slider"
                    value={oi.fontSize}
                    onChange={e => updateOrderIn('fontSize', Number(e.target.value))}
                  />
                  <div className="adm-slider-hints"><span>10px</span><span>18px</span></div>
                </div>

                <div className="adm-field">
                  <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
                    <label className="adm-label">ขนาดหัวบิล</label>
                    <span className="adm-badge-num">{oi.headerFontSize} px</span>
                  </div>
                  <input
                    type="range"
                    min="14"
                    max="26"
                    step="1"
                    className="adm-range-slider"
                    value={oi.headerFontSize}
                    onChange={e => updateOrderIn('headerFontSize', Number(e.target.value))}
                  />
                  <div className="adm-slider-hints"><span>14px</span><span>26px</span></div>
                </div>

                <div className="adm-field">
                  <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
                    <label className="adm-label" style={{ color: 'var(--crimson-500)', fontWeight: 800 }}>ขนาดชื่อเมนู (ครัว)</label>
                    <span className="adm-badge-num" style={{ background: 'var(--crimson-500)', color: '#fff' }}>{oi.itemFontSize} px</span>
                  </div>
                  <input
                    type="range"
                    min="12"
                    max="22"
                    step="1"
                    className="adm-range-slider"
                    value={oi.itemFontSize}
                    onChange={e => updateOrderIn('itemFontSize', Number(e.target.value))}
                  />
                  <div className="adm-slider-hints"><span>12px</span><span>22px</span></div>
                </div>
              </div>

              {/* Font Weight */}
              <div className="adm-field">
                <label className="adm-label">ความหนาตัวอักษร (Font Weight)</label>
                <div className="adm-pills-row">
                  {FONT_WEIGHTS.map(fw => (
                    <button
                      key={fw.id}
                      type="button"
                      className={`adm-pill-btn${oi.fontWeight === fw.id ? ' active' : ''}`}
                      onClick={() => updateOrderIn('fontWeight', fw.id)}
                    >
                      {fw.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Separator Style */}
              <div className="adm-field">
                <label className="adm-label">รูปแบบเส้นคั่น (Separator Style)</label>
                <select
                  className="adm-input"
                  value={oi.separatorStyle}
                  onChange={e => updateOrderIn('separatorStyle', e.target.value)}
                >
                  {SEPARATOR_STYLES.map(s => (
                    <option key={s.id} value={s.id}>{s.label}</option>
                  ))}
                </select>
              </div>

              {/* Toggles for Order In */}
              <div style={{ marginTop: 24, paddingTop: 16, borderTop: '1px solid var(--border-default)' }}>
                <div className="adm-card-title" style={{ fontSize: 14, marginBottom: 12 }}>
                  <i className="fas fa-toggle-on" style={{ color: '#3b82f6' }} /> แสดง / ซ่อน รายละเอียดใน Order In
                </div>

                <div className="adm-toggles-grid">
                  <label className="adm-toggle-label">
                    <input type="checkbox" checked={oi.showCompanyHeader} onChange={e => updateOrderIn('showCompanyHeader', e.target.checked)} />
                    <span>แสดงชื่อร้านด้านบน</span>
                  </label>

                  <label className="adm-toggle-label">
                    <input type="checkbox" checked={oi.showRoomGst} onChange={e => updateOrderIn('showRoomGst', e.target.checked)} />
                    <span>แสดง ROOM & GST</span>
                  </label>

                  <label className="adm-toggle-label">
                    <input type="checkbox" checked={oi.showTime} onChange={e => updateOrderIn('showTime', e.target.checked)} />
                    <span>แสดงวันเวลาที่สั่ง</span>
                  </label>

                  <label className="adm-toggle-label">
                    <input type="checkbox" checked={oi.showOrderedBy} onChange={e => updateOrderIn('showOrderedBy', e.target.checked)} />
                    <span>แสดงชื่อผู้สั่งแต่ละเมนู (เช่น วิน, เต้ย)</span>
                  </label>

                  <label className="adm-toggle-label">
                    <input type="checkbox" checked={oi.showItemPrice} onChange={e => updateOrderIn('showItemPrice', e.target.checked)} />
                    <span>แสดงราคาอาหาร</span>
                  </label>

                  <label className="adm-toggle-label">
                    <input type="checkbox" checked={oi.showAddons} onChange={e => updateOrderIn('showAddons', e.target.checked)} />
                    <span>แสดงรายการ Add-on แยกบรรทัด</span>
                  </label>

                  <label className="adm-toggle-label">
                    <input type="checkbox" checked={oi.showStatusBadge} onChange={e => updateOrderIn('showStatusBadge', e.target.checked)} />
                    <span>แสดงสถานะโต๊ะ [OPEN] / [PAID]</span>
                  </label>
                </div>
              </div>
            </div>
          )}

          {/* TAB 3: Store & Contact Info */}
          {activeSubTab === 'company' && (
            <div className="adm-card">
              <div className="adm-card-header">
                <div className="adm-card-title"><i className="fas fa-store" style={{ color: '#10b981' }} /> ข้อมูลร้าน / บริษัท & ท้ายบิล</div>
              </div>

              <div className="adm-grid-2">
                <div className="adm-field">
                  <label className="adm-label">ชื่อบริษัท / ร้าน (ภาษาอังกฤษ)</label>
                  <input
                    type="text"
                    className="adm-input"
                    value={settings.companyNameEn || ''}
                    onChange={e => updateCompany('companyNameEn', e.target.value)}
                    placeholder="เช่น Sofun Club Co., Ltd."
                  />
                </div>

                <div className="adm-field">
                  <label className="adm-label">ชื่อบริษัท / ร้าน (ภาษาไทย)</label>
                  <input
                    type="text"
                    className="adm-input"
                    value={settings.companyNameTh || ''}
                    onChange={e => updateCompany('companyNameTh', e.target.value)}
                    placeholder="เช่น บริษัท โซฟัน จำกัด"
                  />
                </div>
              </div>

              <div className="adm-grid-2">
                <div className="adm-field">
                  <label className="adm-label">สาขา (Branch)</label>
                  <input
                    type="text"
                    className="adm-input"
                    value={settings.branch || ''}
                    onChange={e => updateCompany('branch', e.target.value)}
                    placeholder="เช่น สาขาอาร์ซีเอ (RCA)"
                  />
                </div>

                <div className="adm-field">
                  <label className="adm-label">เลขประจำตัวผู้เสียภาษี (Tax ID No.)</label>
                  <input
                    type="text"
                    className="adm-input"
                    value={settings.taxId || ''}
                    onChange={e => updateCompany('taxId', e.target.value)}
                    placeholder="เช่น 0105565117207"
                  />
                </div>
              </div>

              <div className="adm-field">
                <label className="adm-label">ที่อยู่บรรทัดที่ 1</label>
                <input
                  type="text"
                  className="adm-input"
                  value={settings.addressLine1 || ''}
                  onChange={e => updateCompany('addressLine1', e.target.value)}
                  placeholder="เช่น 21/81 ซอยศูนย์วิจัย แขวงบางกะปิ เขตห้วยขวาง"
                />
              </div>

              <div className="adm-field">
                <label className="adm-label">ที่อยู่บรรทัดที่ 2 (แขวง/เขต/จังหวัด/รหัสไปรษณีย์)</label>
                <input
                  type="text"
                  className="adm-input"
                  value={settings.addressLine2 || ''}
                  onChange={e => updateCompany('addressLine2', e.target.value)}
                  placeholder="เช่น กรุงเทพ 10310"
                />
              </div>

              <div className="adm-grid-2">
                <div className="adm-field">
                  <label className="adm-label">เบอร์โทรศัพท์ (Phone)</label>
                  <input
                    type="text"
                    className="adm-input"
                    value={settings.phone || ''}
                    onChange={e => updateCompany('phone', e.target.value)}
                    placeholder="เช่น +66 0814661166"
                  />
                </div>

                <div className="adm-field">
                  <label className="adm-label">เว็บไซต์ (Website URL)</label>
                  <input
                    type="text"
                    className="adm-input"
                    value={settings.website || ''}
                    onChange={e => updateCompany('website', e.target.value)}
                    placeholder="เช่น www.sofunclub.com"
                  />
                </div>
              </div>

              <div className="adm-grid-2">
                <div className="adm-field">
                  <label className="adm-label">สโลแกนท้ายบิล (Footer Slogan 1)</label>
                  <input
                    type="text"
                    className="adm-input"
                    value={settings.footerSlogan || ''}
                    onChange={e => updateCompany('footerSlogan', e.target.value)}
                    placeholder="เช่น Just so fun!"
                  />
                </div>

                <div className="adm-field">
                  <label className="adm-label">คำขอบคุณท้ายบิล (Footer Slogan 2)</label>
                  <input
                    type="text"
                    className="adm-input"
                    value={settings.footerThankYou || ''}
                    onChange={e => updateCompany('footerThankYou', e.target.value)}
                    placeholder="เช่น Thank you very much"
                  />
                </div>
              </div>
            </div>
          )}
        </div>

        {/* ── RIGHT COLUMN: Interactive Live Thermal Slip Preview ── */}
        <div className="adm-bill-preview-col">
          <div className="adm-card adm-bill-preview-card">
            <div className="adm-bill-preview-header">
              <span className="adm-bill-preview-title">
                <i className="fas fa-eye" /> ตัวอย่างสลีปแบบเรียลไทม์
              </span>
              <div className="adm-bill-preview-mode-btns">
                <button
                  type="button"
                  className={`adm-pill-btn sm${previewMode === 'payment' ? ' active' : ''}`}
                  onClick={() => setPreviewMode('payment')}
                >
                  สลีปชำระเงิน
                </button>
                <button
                  type="button"
                  className={`adm-pill-btn sm${previewMode === 'orderIn' ? ' active' : ''}`}
                  onClick={() => setPreviewMode('orderIn')}
                >
                  Order In
                </button>
              </div>
            </div>

            <div className="adm-bill-paper-wrap">
              {/* Paper display matching exact thermal style */}
              <div
                className="adm-slip-paper"
                style={{
                  width: (previewMode === 'payment' ? ps.paperWidth : oi.paperWidth) === '58mm' ? '215px' : '302px',
                  fontFamily: previewMode === 'payment' ? ps.fontFamily : oi.fontFamily,
                  fontSize: `${previewMode === 'payment' ? ps.fontSize : oi.fontSize}px`,
                  fontWeight: previewMode === 'payment' ? ps.fontWeight : oi.fontWeight,
                  lineHeight: previewMode === 'payment' ? ps.lineHeight : oi.lineHeight,
                }}
              >
                {/* ── PREVIEW: PAYMENT SLIP ── */}
                {previewMode === 'payment' ? (
                  <>
                    {ps.showCompanyEn && settings.companyNameEn && (
                      <div className="c b" style={{ fontSize: `${ps.headerFontSize}px`, textAlign: ps.headerAlign }}>
                        {settings.companyNameEn}
                      </div>
                    )}
                    {ps.showCompanyTh && settings.companyNameTh && (
                      <div className="c" style={{ textAlign: ps.headerAlign }}>{settings.companyNameTh}</div>
                    )}
                    {ps.showBranch && settings.branch && (
                      <div className="c" style={{ textAlign: ps.headerAlign }}>{settings.branch}</div>
                    )}

                    {ps.showSerialChk && (
                      <>
                        <div>Serial: 0000000042</div>
                        <div>CHK: 00042/4</div>
                      </>
                    )}
                    <div>Open at: {fmtSlipDT(new Date(Date.now() - 7200000))}</div>

                    <div className={`adm-slip-sep ${ps.separatorStyle}`} />

                    {ps.showRoomGst && (
                      <>
                        <div className="c">ROOM: VIP 2 | GST: 4</div>
                        <div className={`adm-slip-sep ${ps.separatorStyle}`} />
                      </>
                    )}

                    <div className="c b" style={{ textAlign: ps.headerAlign }}>{ps.title || 'ORDER'}</div>

                    <table className="adm-slip-table">
                      <tbody>
                        <tr><td>พันธสัญญาปีศาจ ×4</td><td className="r">1,600.00</td></tr>
                        <tr><td>เกี๊ยวซ่าทอด (ชีส) ×2</td><td className="r">198.00</td></tr>
                        <tr><td>โค้กซีโร่ ×4</td><td className="r">140.00</td></tr>
                        <tr><td>Discount (฿100)</td><td className="r">-100.00</td></tr>
                      </tbody>
                    </table>

                    <div className={`adm-slip-sep ${ps.separatorStyle}`} />

                    <table className="adm-slip-table">
                      <tbody>
                        <tr><td>Subtotal:</td><td className="r">1,717.76</td></tr>
                        {ps.showVat && <tr><td>Tax ({ps.vatRate}%):</td><td className="r">120.24</td></tr>}
                        <tr className="b"><td>Total:</td><td className="r">1,838.00</td></tr>
                        <tr><td>Cash:</td><td className="r">1,838.00</td></tr>
                      </tbody>
                    </table>

                    <div className={`adm-slip-sep ${ps.separatorStyle}`} />

                    {ps.showPaidBadge && <div className="b">[PAID]</div>}
                    <div>Print at: {fmtSlipDT(new Date())}</div>
                    {ps.showPrintTimes && <div>Times of Printing: 1</div>}

                    <div className="adm-slip-foot">
                      {ps.showAddress && settings.addressLine1 && <div>{settings.addressLine1}</div>}
                      {ps.showAddress && settings.addressLine2 && <div>{settings.addressLine2}</div>}
                      {ps.showTaxId && settings.taxId && <div>Tax ID No.{settings.taxId}</div>}
                      {ps.showWebsite && settings.website && <div>{settings.website}</div>}
                      {ps.showPhone && settings.phone && <div>Tell {settings.phone}</div>}
                      {ps.showSlogan && settings.footerSlogan && <div>{settings.footerSlogan}</div>}
                      {ps.showSlogan && settings.footerThankYou && <div>{settings.footerThankYou}</div>}
                    </div>
                  </>
                ) : (
                  /* ── PREVIEW: ORDER IN ── */
                  <>
                    <div className="c b" style={{ fontSize: `${oi.headerFontSize}px`, textAlign: oi.headerAlign }}>
                      {oi.headerTitle || 'ORDER IN'}
                    </div>
                    {oi.showCompanyHeader && settings.companyNameTh && (
                      <div className="c">{settings.companyNameTh}</div>
                    )}
                    {oi.subHeader && (
                      <div className="c">{oi.subHeader}</div>
                    )}

                    <div className={`adm-slip-sep ${oi.separatorStyle}`} />

                    {oi.showRoomGst && (
                      <>
                        <div>ROOM: VIP 2 GST: 4</div>
                        <div className={`adm-slip-sep ${oi.separatorStyle}`} />
                      </>
                    )}

                    <table className="adm-slip-table">
                      <tbody>
                        <tr>
                          <td style={{ fontSize: `${oi.itemFontSize}px` }}>เกี๊ยวซ่าทอด ×2 {oi.showOrderedBy ? '(วิน)' : ''}</td>
                          {oi.showItemPrice && <td className="r" style={{ fontSize: `${oi.itemFontSize}px` }}>198.00</td>}
                        </tr>
                        {oi.showAddons && (
                          <tr>
                            <td style={{ paddingLeft: 12, fontSize: `${oi.fontSize}px` }}>+ ชีส ×2</td>
                            {oi.showItemPrice && <td className="r" style={{ fontSize: `${oi.fontSize}px` }}>40.00</td>}
                          </tr>
                        )}
                        <tr>
                          <td style={{ fontSize: `${oi.itemFontSize}px` }}>เฟรนช์ฟรายส์ ×1 {oi.showOrderedBy ? '(เต้ย)' : ''}</td>
                          {oi.showItemPrice && <td className="r" style={{ fontSize: `${oi.itemFontSize}px` }}>89.00</td>}
                        </tr>
                        {oi.showAddons && (
                          <tr>
                            <td style={{ paddingLeft: 12, fontSize: `${oi.fontSize}px` }}>+ ซอสทรัฟเฟิล ×1</td>
                            {oi.showItemPrice && <td className="r" style={{ fontSize: `${oi.fontSize}px` }}>25.00</td>}
                          </tr>
                        )}
                        <tr>
                          <td style={{ fontSize: `${oi.itemFontSize}px` }}>โค้กซีโร่ ×4 {oi.showOrderedBy ? '(พลอย)' : ''}</td>
                          {oi.showItemPrice && <td className="r" style={{ fontSize: `${oi.itemFontSize}px` }}>140.00</td>}
                        </tr>
                      </tbody>
                    </table>

                    <div className={`adm-slip-sep ${oi.separatorStyle}`} />

                    {oi.showStatusBadge && <div>[OPEN]</div>}
                    {oi.showTime && (
                      <>
                        <div>Print at: {fmtSlipDT(new Date())}</div>
                        <div>Times of Printing: 1</div>
                      </>
                    )}
                    {oi.kitchenNote && (
                      <div style={{ marginTop: 8, fontStyle: 'italic', fontSize: `${oi.fontSize}px` }}>
                        * {oi.kitchenNote}
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>

            <div style={{ padding: '12px 16px', background: 'var(--surface-page)', borderTop: '1px solid var(--border-default)', display: 'flex', justifyContent: 'center' }}>
              <button
                type="button"
                className="adm-btn-red"
                style={{ width: '100%', padding: '10px 16px', fontSize: 13 }}
                onClick={handlePrintTest}
              >
                <i className="fas fa-print" /> ทดสอบพิมพ์บิลนี้ ({previewMode === 'payment' ? 'สลีปชำระ' : 'Order In'})
              </button>
            </div>
          </div>
        </div>

      </div>
    </div>
  )
}

// ─── Promotion & New Games Tab ──────────────────────────────────────────────
function PromotionTab({ showToast, allGames = [] }) {
  const MAX_NEW_GAMES = 5

  const [promo, setPromo] = useState({
    heading: 'โปรเปิดตี้สืบคดีสุดคุ้ม',
    month: 'ประจำเดือนนี้',
    description: 'เริ่มต้นง่าย เลือกสคริปต์ที่ชอบ ชวนเพื่อนมาสืบสวน และค้นหาว่าใครคือฆาตกร รับสิทธิพิเศษส่วนลดทันทีเมื่อเปิดตี้หรือจองรอบเล่นล่วงหน้า',
    promoTag: 'SPECIAL PROMOTION',
    badge1: 'สคริปต์ยอดฮิต',
    badge2: 'ส่วนลดพิเศษ',
    badge3: 'จำนวนจำกัด',
    bannerUrl: '',
    discountAmount: '100',
    discountType: 'party', // 'party' (ลดทั้งตี้) | 'person' (ลดต่อคน)
    buttonText: 'จองรอบรับสิทธิ์เลย',
    buttonLink: 'booking', // 'booking' | 'games' | 'party'
    newGameIds: [], // array of up to 5 game IDs
    customCovers: {}, // { [gameId]: url }
  })
  const [saving, setSaving] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [uploadingBanner, setUploadingBanner] = useState(false)
  const [uploadingCoverFor, setUploadingCoverFor] = useState(null)
  const [gameSearch, setGameSearch] = useState('')
  const [showGamePicker, setShowGamePicker] = useState(false)

  // Using shared high-speed Google Edge CDN (convertImg imported from imageUrl)

  useEffect(() => {
    getDoc(doc(db, 'settings', 'promotion')).then(snap => {
      if (snap.exists()) {
        const d = snap.data()
        setPromo(p => ({
          ...p,
          ...d,
          discountType: d.discountType || 'party',
          newGameIds: Array.isArray(d.newGameIds) ? d.newGameIds.slice(0, MAX_NEW_GAMES) : [],
          customCovers: d.customCovers || {},
        }))
      }
      setLoaded(true)
    })
  }, [])

  const save = async () => {
    setSaving(true)
    try {
      const promoData = {
        ...promo,
        newGameIds: (promo.newGameIds || []).slice(0, MAX_NEW_GAMES),
      }
      await setDoc(doc(db, 'settings', 'promotion'), {
        ...promoData,
        updatedAt: serverTimestamp(),
      })
      try {
        localStorage.setItem('sofun_cached_promo_settings', JSON.stringify(promoData))
        localStorage.removeItem('sofun_cached_hero_games')
      } catch {}
      showToast('บันทึกโปรโมชั่นและเกมใหม่สำเร็จ')
    } catch (err) {
      console.error(err)
      showToast('บันทึกล้มเหลว: ' + err.message, 'error')
    } finally {
      setSaving(false)
    }
  }

  // Handle Banner Upload
  const handleBannerUpload = async (e) => {
    const file = e.target.files?.[0]
    if (!file) return
    setUploadingBanner(true)
    try {
      const { ref: storageRef, uploadBytes, getDownloadURL } = await import('firebase/storage')
      const { storage } = await import('../firebase')
      const r = storageRef(storage, `promotions/${Date.now()}_${file.name}`)
      const snap = await uploadBytes(r, file)
      const url = await getDownloadURL(snap.ref)
      setPromo(p => ({ ...p, bannerUrl: url }))
      showToast('อัพโหลดรูปโปรโมชั่นสำเร็จ')
    } catch (err) {
      console.error(err)
      showToast('อัพโหลดรูปล้มเหลว', 'error')
    } finally {
      setUploadingBanner(false)
    }
  }

  // Handle Custom Cover Upload for a Game
  const handleGameCoverUpload = async (gameId, e) => {
    const file = e.target.files?.[0]
    if (!file) return
    setUploadingCoverFor(gameId)
    try {
      const { ref: storageRef, uploadBytes, getDownloadURL } = await import('firebase/storage')
      const { storage } = await import('../firebase')
      const r = storageRef(storage, `newGameCovers/${Date.now()}_${file.name}`)
      const snap = await uploadBytes(r, file)
      const url = await getDownloadURL(snap.ref)
      setPromo(p => ({
        ...p,
        customCovers: { ...(p.customCovers || {}), [gameId]: url }
      }))
      showToast('อัพโหลดปกเกมสำเร็จ')
    } catch (err) {
      console.error(err)
      showToast('อัพโหลดปกเกมล้มเหลว', 'error')
    } finally {
      setUploadingCoverFor(null)
    }
  }

  const handleAddGame = (gameId) => {
    if ((promo.newGameIds || []).includes(gameId)) return
    if ((promo.newGameIds || []).length >= MAX_NEW_GAMES) {
      showToast(`เลือกเกมใหม่ได้สูงสุด ${MAX_NEW_GAMES} เกมเท่านั้น`, 'warning')
      return
    }
    setPromo(p => ({
      ...p,
      newGameIds: [...(p.newGameIds || []), gameId]
    }))
    setShowGamePicker(false)
    setGameSearch('')
  }

  const handleRemoveGame = (gameId) => {
    setPromo(p => {
      const nextIds = (p.newGameIds || []).filter(id => id !== gameId)
      const nextCovers = { ...(p.customCovers || {}) }
      delete nextCovers[gameId]
      return { ...p, newGameIds: nextIds, customCovers: nextCovers }
    })
  }

  const handleMoveGame = (fromIdx, toIdx) => {
    if (toIdx < 0 || toIdx >= (promo.newGameIds || []).length) return
    setPromo(p => {
      const next = [...(p.newGameIds || [])]
      const [moved] = next.splice(fromIdx, 1)
      next.splice(toIdx, 0, moved)
      return { ...p, newGameIds: next }
    })
  }

  const field = (label, key, placeholder, type = 'text') => (
    <div className="adm-field" style={{ marginBottom: 14 }}>
      <label className="adm-label" style={{ color: '#334155', fontWeight: 800, fontSize: 11, marginBottom: 6, display: 'block' }}>
        {label}
      </label>
      {type === 'textarea'
        ? <textarea
            className="adm-input adm-textarea"
            value={promo[key] || ''}
            placeholder={placeholder}
            onChange={e => setPromo(p => ({ ...p, [key]: e.target.value }))}
            rows={3}
            style={{
              background: '#ffffff', color: '#0f172a', border: '1.5px solid #cbd5e1',
              borderRadius: 10, padding: '10px 14px', fontSize: 13, width: '100%',
            }}
          />
        : <input
            className="adm-input"
            type={type}
            value={promo[key] || ''}
            placeholder={placeholder}
            onChange={e => setPromo(p => ({ ...p, [key]: e.target.value }))}
            style={{
              background: '#ffffff', color: '#0f172a', border: '1.5px solid #cbd5e1',
              borderRadius: 10, padding: '10px 14px', fontSize: 13, width: '100%',
            }}
          />
      }
    </div>
  )

  if (!loaded) return <div className="adm-loading"><div className="spinner" /></div>

  // Filter games from inventory for picker
  const filteredAvailableGames = allGames.filter(g =>
    !(promo.newGameIds || []).includes(g.id) &&
    ((g.title || g.name || '').toLowerCase().includes(gameSearch.toLowerCase()) ||
     (g.difficulty || '').toLowerCase().includes(gameSearch.toLowerCase()) ||
     (g.tags || []).some(t => t.toLowerCase().includes(gameSearch.toLowerCase())))
  )

  const selectedGamesList = (promo.newGameIds || []).map(id => allGames.find(g => g.id === id)).filter(Boolean)

  const DISCOUNT_PRESETS = ['50', '100', '200', '300', '500', '10%', '15%', '20%']

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      <style>{`
        .adm-promo-workspace-light {
          display: grid;
          grid-template-columns: minmax(0, 1fr) 390px;
          gap: 24px;
          align-items: start;
        }
        @media (max-width: 1100px) {
          .adm-promo-workspace-light {
            grid-template-columns: 1fr;
          }
        }
        .adm-promo-card-light {
          background: #ffffff;
          border: 1px solid #e2e8f0;
          border-radius: 16px;
          padding: 22px;
          box-shadow: 0 4px 16px rgba(0, 0, 0, 0.03);
          transition: all 0.2s ease;
        }
        .adm-promo-card-light:hover {
          border-color: #cbd5e1;
          box-shadow: 0 6px 20px rgba(0, 0, 0, 0.06);
        }
        .adm-promo-slots-grid-5-light {
          display: grid;
          grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
          gap: 14px;
        }
        .adm-promo-slot-card-5-light {
          background: #ffffff;
          border: 1.5px solid #e2e8f0;
          border-radius: 12px;
          padding: 12px;
          display: flex;
          flex-direction: column;
          gap: 10px;
          position: relative;
          box-shadow: 0 2px 8px rgba(0, 0, 0, 0.04);
          transition: all 0.2s ease;
        }
        .adm-promo-slot-card-5-light:hover {
          border-color: #e50914;
          transform: translateY(-2px);
          box-shadow: 0 8px 24px rgba(229, 9, 20, 0.12);
        }
        .adm-promo-slot-empty-5-light {
          background: #f8fafc;
          border: 2px dashed #cbd5e1;
          border-radius: 12px;
          padding: 20px 14px;
          display: flex;
          flex-direction: column;
          align-items: center;
          justifyContent: center;
          gap: 8px;
          min-height: 200px;
          cursor: pointer;
          transition: all 0.2s ease;
        }
        .adm-promo-slot-empty-5-light:hover {
          background: #fff5f5;
          border-color: #e50914;
          transform: translateY(-2px);
        }
      `}</style>

      {/* ── Top Header Bar ── */}
      <div style={{
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        padding: '18px 24px', borderRadius: 16, background: '#ffffff',
        border: '1px solid #e2e8f0', boxShadow: '0 4px 16px rgba(0, 0, 0, 0.04)',
        flexWrap: 'wrap', gap: 14,
      }}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 18, fontWeight: 900, color: '#0f172a' }}>
            <span style={{ width: 34, height: 34, borderRadius: 10, background: 'rgba(229,9,20,0.1)', color: 'var(--crimson-500)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 15 }}>
              <i className="fas fa-bullhorn" />
            </span>
            จัดการโปรโมชั่น & สปอตไลท์ 5 เกมใหม่
          </div>
          <div style={{ fontSize: 12.5, color: '#64748b', marginTop: 4, fontWeight: 500 }}>
            ควบคุมแคมเปญโปรโมชั่น ส่วนลด แบนเนอร์ และคัดสรรเกมใหม่ประจำร้านสูงสุด 5 เกมขึ้นแสดงในหน้าหลักและหน้าเกม
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <div style={{
            display: 'inline-flex', alignItems: 'center', gap: 7, padding: '7px 15px',
            borderRadius: 999, background: 'rgba(34,197,94,0.1)', border: '1px solid rgba(34,197,94,0.3)',
            color: '#16a34a', fontSize: 11.5, fontWeight: 800,
          }}>
            <span style={{ width: 7, height: 7, borderRadius: '50%', background: '#22c55e', boxShadow: '0 0 8px #22c55e' }} />
            โชว์บนหน้าหลัก (Live on Homepage)
          </div>
          <button
            type="button"
            className="adm-btn-red"
            onClick={save}
            disabled={saving}
            style={{ padding: '10px 22px', fontSize: 13, fontWeight: 800, borderRadius: 10, display: 'inline-flex', alignItems: 'center', gap: 8 }}
          >
            {saving ? <span className="spinner-sm" /> : <><i className="fas fa-save" /> บันทึกการเปลี่ยนแปลง</>}
          </button>
        </div>
      </div>

      {/* ── Studio 2-Column Workspace ── */}
      <div className="adm-promo-workspace-light">

        {/* ── LEFT: Controls & Form Sections ── */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>

          {/* Section 1: แบนเนอร์และภาพประกอบ */}
          <div className="adm-promo-card-light">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <span style={{ width: 30, height: 30, borderRadius: 8, background: 'rgba(229,9,20,0.1)', color: 'var(--crimson-500)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 13 }}>
                  <i className="fas fa-image" />
                </span>
                <span style={{ fontSize: 15, fontWeight: 800, color: '#0f172a' }}>รูปภาพโปรโมชั่น (แบนเนอร์ / โปสเตอร์)</span>
              </div>
              <span style={{ fontSize: 11.5, color: '#64748b', fontWeight: 700, background: '#f1f5f9', padding: '3px 8px', borderRadius: 6 }}>สัดส่วนแนะนำ 16:9</span>
            </div>

            <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginBottom: 14 }}>
              <label style={{
                display: 'inline-flex', alignItems: 'center', gap: 8, padding: '10px 18px', borderRadius: 8,
                background: 'var(--crimson-500)', color: '#fff', fontSize: 13, fontWeight: 700, cursor: 'pointer',
                transition: 'opacity 0.15s', opacity: uploadingBanner ? 0.6 : 1, boxShadow: '0 2px 8px rgba(229,9,20,0.25)',
              }}>
                <i className={`fas ${uploadingBanner ? 'fa-spinner fa-spin' : 'fa-upload'}`} />
                {uploadingBanner ? 'กำลังอัพโหลด...' : 'อัพโหลดรูปโปรโมชั่น'}
                <input type="file" accept="image/*" onChange={handleBannerUpload} disabled={uploadingBanner} style={{ display: 'none' }} />
              </label>

              {promo.bannerUrl && (
                <button
                  type="button"
                  onClick={() => setPromo(p => ({ ...p, bannerUrl: '' }))}
                  style={{
                    background: '#fef2f2', border: '1px solid #fecaca',
                    color: '#dc2626', padding: '10px 14px', borderRadius: 8, cursor: 'pointer', fontSize: 12.5, fontWeight: 700,
                    display: 'inline-flex', alignItems: 'center', gap: 6,
                  }}
                >
                  <i className="fas fa-trash-alt" /> นำรูปออก
                </button>
              )}
            </div>

            <div style={{ marginBottom: 14 }}>
              <input
                className="adm-input"
                type="text"
                value={promo.bannerUrl || ''}
                placeholder="หรือวาง URL รูปภาพโดยตรง (https://... หรือ Google Drive)"
                onChange={e => setPromo(p => ({ ...p, bannerUrl: e.target.value }))}
                style={{
                  background: '#ffffff', color: '#0f172a', border: '1.5px solid #cbd5e1',
                  borderRadius: 10, padding: '10px 14px', fontSize: 13, width: '100%',
                }}
              />
            </div>

            {promo.bannerUrl && (
              <div style={{
                position: 'relative', borderRadius: 12, overflow: 'hidden',
                border: '1.5px solid #e2e8f0', aspectRatio: '16/9', maxHeight: 220, background: '#f8fafc',
                boxShadow: '0 4px 14px rgba(0,0,0,0.05)',
              }}>
                <img
                  src={convertImg(promo.bannerUrl, 800)}
                  alt="Promo Banner Preview"
                  style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                  onError={e => e.currentTarget.parentElement.style.display = 'none'}
                />
              </div>
            )}
          </div>

          {/* Section 2: การตั้งค่าส่วนลด */}
          <div className="adm-promo-card-light">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <span style={{ width: 30, height: 30, borderRadius: 8, background: 'rgba(245,158,11,0.12)', color: '#d97706', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 13 }}>
                  <i className="fas fa-tags" />
                </span>
                <span style={{ fontSize: 15, fontWeight: 800, color: '#0f172a' }}>การตั้งค่าส่วนลด (Discount Price & Type)</span>
              </div>
              <span style={{ fontSize: 11.5, color: '#b45309', background: '#fef3c7', border: '1px solid #fde68a', padding: '3px 9px', borderRadius: 6, fontWeight: 800 }}>
                ตั๋วส่วนลด
              </span>
            </div>

            <div className="adm-field-row" style={{ alignItems: 'flex-start' }}>
              <div className="adm-field" style={{ flex: 1 }}>
                <label className="adm-label" style={{ color: '#334155', fontWeight: 800, fontSize: 11, marginBottom: 6, display: 'block' }}>
                  ราคาส่วนลด (ใส่จำนวนเงิน หรือ %)
                </label>
                <input
                  className="adm-input"
                  type="text"
                  value={promo.discountAmount || ''}
                  placeholder="เช่น 100 บาท หรือ 15%"
                  onChange={e => setPromo(p => ({ ...p, discountAmount: e.target.value }))}
                  style={{
                    background: '#ffffff', color: '#0f172a', border: '1.5px solid #cbd5e1',
                    borderRadius: 10, padding: '10px 14px', fontSize: 13, width: '100%',
                  }}
                />
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 10 }}>
                  {DISCOUNT_PRESETS.map(preset => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setPromo(p => ({ ...p, discountAmount: preset }))}
                      style={{
                        padding: '4px 10px', borderRadius: 7, fontSize: 11.5, fontWeight: 800,
                        background: promo.discountAmount === preset ? '#fef3c7' : '#f1f5f9',
                        border: `1.5px solid ${promo.discountAmount === preset ? '#f59e0b' : '#cbd5e1'}`,
                        color: promo.discountAmount === preset ? '#b45309' : '#334155',
                        cursor: 'pointer', transition: 'all 0.15s ease',
                      }}
                    >
                      {preset.includes('%') ? preset : `฿${preset}`}
                    </button>
                  ))}
                </div>
              </div>

              <div className="adm-field" style={{ flex: 1.2 }}>
                <label className="adm-label" style={{ color: '#334155', fontWeight: 800, fontSize: 11, marginBottom: 6, display: 'block' }}>
                  ประเภทส่วนลด (ลดทั้งตี้ หรือ ลดต่อคน)
                </label>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                  <button
                    type="button"
                    onClick={() => setPromo(p => ({ ...p, discountType: 'party' }))}
                    style={{
                      padding: '11px 14px', borderRadius: 10, fontSize: 12.5, fontWeight: 800,
                      cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
                      background: promo.discountType === 'party' ? '#fee2e2' : '#f8fafc',
                      border: `2px solid ${promo.discountType === 'party' ? 'var(--crimson-500)' : '#cbd5e1'}`,
                      color: promo.discountType === 'party' ? '#991b1b' : '#475569',
                      boxShadow: promo.discountType === 'party' ? '0 2px 8px rgba(229,9,20,0.15)' : 'none',
                    }}
                  >
                    <i className="fas fa-users" style={{ color: promo.discountType === 'party' ? 'var(--crimson-500)' : 'inherit' }} />
                    ลดทั้งตี้
                  </button>
                  <button
                    type="button"
                    onClick={() => setPromo(p => ({ ...p, discountType: 'person' }))}
                    style={{
                      padding: '11px 14px', borderRadius: 10, fontSize: 12.5, fontWeight: 800,
                      cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
                      background: promo.discountType === 'person' ? '#fee2e2' : '#f8fafc',
                      border: `2px solid ${promo.discountType === 'person' ? 'var(--crimson-500)' : '#cbd5e1'}`,
                      color: promo.discountType === 'person' ? '#991b1b' : '#475569',
                      boxShadow: promo.discountType === 'person' ? '0 2px 8px rgba(229,9,20,0.15)' : 'none',
                    }}
                  >
                    <i className="fas fa-user" style={{ color: promo.discountType === 'person' ? 'var(--crimson-500)' : 'inherit' }} />
                    ลดต่อคน
                  </button>
                </div>
                <div style={{ fontSize: 11.5, color: '#64748b', marginTop: 8, fontWeight: 500 }}>
                  {promo.discountType === 'person' ? 'คำนวณหักลบรายคนตามจำนวนผู้เล่นในปาร์ตี้' : 'หักลบยอดรวมของทั้งปาร์ตี้ในบิลทันที'}
                </div>
              </div>
            </div>
          </div>

          {/* Section 3: เนื้อหาและข้อความแคมเปญ */}
          <div className="adm-promo-card-light">
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16 }}>
              <span style={{ width: 30, height: 30, borderRadius: 8, background: 'rgba(56,189,248,0.12)', color: '#0284c7', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 13 }}>
                <i className="fas fa-pen-nib" />
              </span>
              <span style={{ fontSize: 15, fontWeight: 800, color: '#0f172a' }}>ข้อความโปรโมชั่นและปุ่มกด (Campaign Details)</span>
            </div>

            <div className="adm-field-row">
              {field('หัวข้อโปรโมชั่น', 'heading', 'เช่น โปรเปิดตี้สืบคดีสุดคุ้ม')}
              {field('ช่วงเวลา / เทศกาล', 'month', 'เช่น ประจำเดือนนี้ หรือ ฉลองฮาโลวีน')}
            </div>

            {field('คำอธิบายโปรโมชั่น', 'description', 'รายละเอียดและเงื่อนไขโปรโมชั่น...', 'textarea')}

            <div className="adm-field-row">
              {field('ป้ายกำกับด้านบน (Badge Tag)', 'promoTag', 'SPECIAL PROMOTION')}
              {field('ข้อความปุ่ม CTA', 'buttonText', 'จองรอบรับสิทธิ์เลย')}
              <div className="adm-field" style={{ marginBottom: 14 }}>
                <label className="adm-label" style={{ color: '#334155', fontWeight: 800, fontSize: 11, marginBottom: 6, display: 'block' }}>
                  ปุ่มลิงก์ไปยังหน้า
                </label>
                <select
                  className="adm-input"
                  value={promo.buttonLink || 'booking'}
                  onChange={e => setPromo(p => ({ ...p, buttonLink: e.target.value }))}
                  style={{
                    background: '#ffffff', color: '#0f172a', border: '1.5px solid #cbd5e1',
                    borderRadius: 10, padding: '10px 14px', fontSize: 13, width: '100%',
                  }}
                >
                  <option value="booking">หน้าจองห้อง / ปฏิทิน (Booking)</option>
                  <option value="games">หน้าคลังเกม (Games)</option>
                  <option value="party">หน้าร่วมตี้ (Party)</option>
                </select>
              </div>
            </div>
          </div>

          {/* Section 4: สปอตไลท์ 5 เกมใหม่ล่าสุด (Spotlight Slots) */}
          <div className="adm-promo-card-light">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <span style={{ width: 30, height: 30, borderRadius: 8, background: 'rgba(168,85,247,0.12)', color: '#7c3aed', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 13 }}>
                  <i className="fas fa-layer-group" />
                </span>
                <div>
                  <div style={{ fontSize: 15, fontWeight: 800, color: '#0f172a' }}>สปอตไลท์ 5 เกมใหม่ของร้าน (Spotlight Slots)</div>
                  <div style={{ fontSize: 12, color: '#64748b', marginTop: 2 }}>เลือกลำดับเกมใหม่เพื่อนำเสนอใน Hero Carousel หน้าหลักและหน้าสคริปต์ (สูงสุด 5 เกม)</div>
                </div>
              </div>
              <span style={{
                fontSize: 12, background: (promo.newGameIds || []).length === MAX_NEW_GAMES ? '#dcfce7' : '#fef3c7',
                color: (promo.newGameIds || []).length === MAX_NEW_GAMES ? '#15803d' : '#b45309',
                padding: '4px 11px', borderRadius: 8, fontWeight: 800, border: '1px solid rgba(0,0,0,0.06)',
              }}>
                {(promo.newGameIds || []).length} / {MAX_NEW_GAMES} สล็อต
              </span>
            </div>

            {/* Slots Grid: 5 Slots */}
            <div className="adm-promo-slots-grid-5-light" style={{ marginBottom: 16 }}>
              {Array.from({ length: MAX_NEW_GAMES }, (_, slotIdx) => {
                const gameId = (promo.newGameIds || [])[slotIdx]
                const game = gameId ? allGames.find(g => g.id === gameId) : null
                const customCover = gameId ? promo.customCovers?.[gameId] : null
                const displayCover = customCover || game?.image || game?.coverUrl

                if (!game) {
                  return (
                    <div
                      key={slotIdx}
                      className="adm-promo-slot-empty-5-light"
                      onClick={() => setShowGamePicker(true)}
                    >
                      <div style={{ width: 40, height: 40, borderRadius: '50%', background: '#e2e8f0', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 15, color: '#475569' }}>
                        <i className="fas fa-plus" />
                      </div>
                      <div style={{ fontSize: 13, fontWeight: 800, color: '#1e293b' }}>
                        สล็อต #{slotIdx + 1} (ว่าง)
                      </div>
                      <div style={{ fontSize: 11, color: '#64748b' }}>
                        คลิกเพื่อเลือกเกมจากคลัง
                      </div>
                    </div>
                  )
                }

                return (
                  <div key={slotIdx} className="adm-promo-slot-card-5-light">
                    {/* Badge Slot Header & Reordering */}
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                      <span style={{ fontSize: 10.5, fontWeight: 900, color: '#b91c1c', background: '#fee2e2', padding: '2px 8px', borderRadius: 5 }}>
                        สล็อต #{slotIdx + 1}
                      </span>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                        {slotIdx > 0 && (
                          <button
                            type="button"
                            onClick={() => handleMoveGame(slotIdx, slotIdx - 1)}
                            title="เลื่อนขึ้นหน้า"
                            style={{ background: '#f1f5f9', border: '1px solid #cbd5e1', color: '#1e293b', cursor: 'pointer', fontSize: 10, padding: '3px 7px', borderRadius: 5 }}
                          >
                            <i className="fas fa-chevron-left" />
                          </button>
                        )}
                        {slotIdx < (promo.newGameIds || []).length - 1 && (
                          <button
                            type="button"
                            onClick={() => handleMoveGame(slotIdx, slotIdx + 1)}
                            title="เลื่อนไปหลัง"
                            style={{ background: '#f1f5f9', border: '1px solid #cbd5e1', color: '#1e293b', cursor: 'pointer', fontSize: 10, padding: '3px 7px', borderRadius: 5 }}
                          >
                            <i className="fas fa-chevron-right" />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => handleRemoveGame(game.id)}
                          title="นำออกจากเกมใหม่"
                          style={{
                            background: '#fee2e2', border: '1px solid #fecaca', color: '#dc2626', cursor: 'pointer',
                            fontSize: 11, padding: '3px 7px', borderRadius: 5, marginLeft: 2,
                          }}
                        >
                          <i className="fas fa-times" />
                        </button>
                      </div>
                    </div>

                    {/* Game Info Row */}
                    <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                      <div style={{ width: 52, height: 70, borderRadius: 6, overflow: 'hidden', flexShrink: 0, background: '#f1f5f9', border: '1px solid #e2e8f0', position: 'relative' }}>
                        {displayCover ? (
                          <img src={convertImg(displayCover, 300)} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                        ) : (
                          <div style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#94a3b8' }}>
                            <i className="fas fa-image" />
                          </div>
                        )}
                        {customCover && (
                          <span style={{ position: 'absolute', bottom: 2, right: 2, background: 'var(--crimson-500)', color: '#fff', fontSize: 7.5, fontWeight: 900, padding: '1px 4px', borderRadius: 3 }}>
                            ปกพิเศษ
                          </span>
                        )}
                      </div>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ fontSize: 12.5, fontWeight: 800, color: '#0f172a', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          {game.title || game.name}
                        </div>
                        <div style={{ fontSize: 10.5, color: '#64748b', marginTop: 2, fontWeight: 600 }}>
                          {game.players ? `${game.players} คน` : ''} · {game.difficulty || ''}
                        </div>
                        {game.price !== undefined && (
                          <div style={{ fontSize: 12, fontWeight: 900, color: '#b45309', marginTop: 3 }}>
                            ฿{game.fullPrice ?? game.price}
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Upload Custom Cover */}
                    <div style={{ marginTop: 'auto', paddingTop: 8, borderTop: '1px solid #e2e8f0' }}>
                      <label style={{
                        display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 5,
                        padding: '6px 8px', borderRadius: 6, background: '#f1f5f9', border: '1px solid #cbd5e1',
                        color: '#1e293b', fontSize: 10.5, fontWeight: 700, cursor: 'pointer',
                        transition: 'background 0.15s',
                      }}>
                        <i className={`fas ${uploadingCoverFor === game.id ? 'fa-spinner fa-spin' : 'fa-camera'}`} />
                        {uploadingCoverFor === game.id ? 'กำลังอัพ...' : customCover ? 'เปลี่ยนปก' : 'อัพโหลดปกพิเศษ'}
                        <input type="file" accept="image/*" onChange={e => handleGameCoverUpload(game.id, e)} disabled={uploadingCoverFor === game.id} style={{ display: 'none' }} />
                      </label>
                      {customCover && (
                        <button
                          type="button"
                          onClick={() => setPromo(p => {
                            const nextCovers = { ...(p.customCovers || {}) }
                            delete nextCovers[game.id]
                            return { ...p, customCovers: nextCovers }
                          })}
                          style={{
                            width: '100%', marginTop: 3, background: 'none', border: 'none',
                            color: '#64748b', fontSize: 10, cursor: 'pointer', padding: 2, fontWeight: 600,
                          }}
                        >
                          รีเซ็ตเป็นปกเดิม
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>

            {/* Picker Button / Drawer */}
            {(promo.newGameIds || []).length < MAX_NEW_GAMES && (
              <div>
                {!showGamePicker ? (
                  <button
                    type="button"
                    onClick={() => setShowGamePicker(true)}
                    style={{
                      padding: '11px 20px', borderRadius: 9, background: '#f5f3ff',
                      border: '1.5px solid #ddd6fe', color: '#6d28d9', fontSize: 13,
                      fontWeight: 800, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 8,
                      transition: 'all 0.15s ease',
                    }}
                  >
                    <i className="fas fa-plus" /> เลือกเกมจากคลังมาเพิ่ม (ว่างอีก {MAX_NEW_GAMES - (promo.newGameIds || []).length} สล็อต)
                  </button>
                ) : (
                  <div style={{
                    background: '#ffffff', border: '1.5px solid #cbd5e1',
                    borderRadius: 14, padding: 18, boxShadow: '0 8px 30px rgba(0,0,0,0.08)',
                  }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
                      <div style={{ fontSize: 14, fontWeight: 800, color: '#0f172a' }}>
                        เลือกเกมจากคลังเพื่อเข้าสล็อต ({filteredAvailableGames.length} เกมที่เลือกได้)
                      </div>
                      <button
                        type="button"
                        onClick={() => setShowGamePicker(false)}
                        style={{ background: 'none', border: 'none', color: '#64748b', cursor: 'pointer', fontSize: 16 }}
                      >
                        <i className="fas fa-times" /> ปิด
                      </button>
                    </div>
                    <input
                      type="text"
                      className="adm-input"
                      placeholder="ค้นหาชื่อเกม หมวดหมู่ หรือความยาก..."
                      value={gameSearch}
                      onChange={e => setGameSearch(e.target.value)}
                      style={{
                        marginBottom: 12, background: '#ffffff', color: '#0f172a',
                        border: '1.5px solid #cbd5e1', borderRadius: 10, padding: '10px 14px',
                      }}
                    />
                    <div style={{ maxHeight: 260, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 7 }}>
                      {filteredAvailableGames.length === 0 ? (
                        <div style={{ textAlign: 'center', color: '#94a3b8', padding: 24, fontSize: 12.5 }}>
                          ไม่พบเกมที่ค้นหา
                        </div>
                      ) : (
                        filteredAvailableGames.map(g => (
                          <div
                            key={g.id}
                            onClick={() => handleAddGame(g.id)}
                            style={{
                              display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                              padding: '9px 14px', borderRadius: 10, background: '#f8fafc',
                              border: '1px solid #e2e8f0', cursor: 'pointer',
                              transition: 'all 0.15s ease',
                            }}
                            onMouseEnter={e => {
                              e.currentTarget.style.background = '#f1f5f9';
                              e.currentTarget.style.borderColor = '#cbd5e1';
                            }}
                            onMouseLeave={e => {
                              e.currentTarget.style.background = '#f8fafc';
                              e.currentTarget.style.borderColor = '#e2e8f0';
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
                              <div style={{ width: 34, height: 46, borderRadius: 5, overflow: 'hidden', background: '#e2e8f0', flexShrink: 0 }}>
                                {(g.image || g.coverUrl) && (
                                  <img src={convertImg(g.image || g.coverUrl, 100)} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                                )}
                              </div>
                              <div style={{ minWidth: 0 }}>
                                <div style={{ fontSize: 13, fontWeight: 800, color: '#0f172a', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                  {g.title || g.name}
                                </div>
                                <div style={{ fontSize: 11, color: '#64748b', fontWeight: 600 }}>
                                  {g.players} คน · {g.difficulty || ''}
                                </div>
                              </div>
                            </div>
                            <button
                              type="button"
                              style={{
                                background: 'var(--crimson-500)', border: 'none', color: '#fff',
                                padding: '6px 14px', borderRadius: 7, fontSize: 12, fontWeight: 800, cursor: 'pointer',
                              }}
                            >
                              + เลือกเข้าสล็อต
                            </button>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

        </div>

        {/* ── RIGHT: Sticky Editorial Live Preview ── */}
        <div style={{
          position: 'sticky', top: 20, display: 'flex', flexDirection: 'column', gap: 16,
        }}>
          {/* Preview Header */}
          <div style={{
            display: 'flex', alignItems: 'center', justifyContent: 'space-between',
            padding: '12px 18px', borderRadius: 12, background: '#ffffff',
            border: '1px solid #e2e8f0', boxShadow: '0 2px 8px rgba(0,0,0,0.03)',
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <i className="fas fa-desktop" style={{ color: 'var(--crimson-500)', fontSize: 13 }} />
              <span style={{ fontSize: 13.5, fontWeight: 800, color: '#0f172a' }}>
                ตัวอย่างแสดงผลจริง (Live Preview)
              </span>
            </div>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 10.5, fontWeight: 800, color: '#16a34a' }}>
              <span style={{ width: 6, height: 6, borderRadius: '50%', background: '#22c55e', boxShadow: '0 0 6px #22c55e' }} />
              LIVE UPDATE
            </div>
          </div>

          {/* Miniature replica of Homepage cards */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>

            {/* Promo Dossier Card */}
            <div style={{
              background: '#ffffff',
              borderRadius: 16, border: '1px solid #e2e8f0',
              padding: '20px', position: 'relative', overflow: 'hidden',
              boxShadow: '0 6px 20px rgba(0,0,0,0.06)',
            }}>
              <div style={{ position: 'absolute', top: 0, left: 0, right: 0, height: 3, background: 'linear-gradient(90deg, var(--crimson-500), transparent 70%)' }} />

              {/* Eyebrow Pill */}
              <div style={{
                display: 'inline-flex', alignItems: 'center', gap: 6, padding: '4px 10px', borderRadius: 999,
                background: '#fee2e2', border: '1px solid #fecaca',
                color: '#b91c1c', fontSize: 10, fontWeight: 800, letterSpacing: '0.12em',
                textTransform: 'uppercase', marginBottom: 12, width: 'fit-content',
              }}>
                <span style={{ width: 5, height: 5, borderRadius: '50%', background: 'var(--crimson-500)', boxShadow: '0 0 6px var(--crimson-500)', display: 'inline-block' }} />
                <span>PROMOTION · {promo.month || 'สิทธิพิเศษ'}</span>
              </div>

              {/* Heading */}
              <div style={{
                fontFamily: "'Bebas Neue',sans-serif", fontSize: 28, lineHeight: 1,
                textTransform: 'uppercase', color: '#0f172a', marginBottom: 12,
              }}>
                {promo.heading || 'โปรเปิดตี้สืบคดีสุดคุ้ม'}
              </div>

              {/* Discount Ticket / Voucher Stamp */}
              {promo.discountAmount && (
                <div style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10,
                  padding: '10px 14px', background: '#fff5f5',
                  border: '1.5px dashed #fca5a5', borderRadius: 12, marginBottom: 14,
                }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <div style={{ width: 32, height: 32, borderRadius: 8, background: '#fee2e2', color: '#b91c1c', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 13, flexShrink: 0 }}>
                      <i className="fas fa-ticket-alt" />
                    </div>
                    <div>
                      <div style={{ fontSize: 9.5, fontWeight: 800, letterSpacing: '0.1em', textTransform: 'uppercase', color: '#991b1b' }}>
                        สิทธิ์ส่วนลดพิเศษ
                      </div>
                      <div style={{ fontSize: 11.5, fontWeight: 700, color: '#334155' }}>
                        {promo.discountType === 'person' ? 'ลดต่อคนในรอบเล่น' : 'ส่วนลดทั้งปาร์ตี้'}
                      </div>
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                    <span style={{ fontSize: 13, fontWeight: 900, color: 'var(--crimson-500)' }}>฿</span>
                    <span style={{ fontFamily: "'Bebas Neue',sans-serif", fontSize: 26, lineHeight: 1, color: '#0f172a' }}>
                      {promo.discountAmount}
                    </span>
                    <span style={{
                      fontSize: 8.5, fontWeight: 900, padding: '3px 7px', borderRadius: 999,
                      background: 'var(--crimson-500)', color: '#fff', textTransform: 'uppercase',
                    }}>
                      {promo.discountType === 'person' ? 'ลดต่อคน' : 'ลดทั้งตี้'}
                    </span>
                  </div>
                </div>
              )}

              {/* Banner Image Preview */}
              {promo.bannerUrl && (
                <div style={{
                  borderRadius: 12, overflow: 'hidden', marginBottom: 14,
                  border: '1px solid #e2e8f0', aspectRatio: '16/9', maxHeight: 150, background: '#f8fafc',
                }}>
                  <img
                    src={convertImg(promo.bannerUrl, 600)}
                    alt=""
                    style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                  />
                </div>
              )}

              {/* Description */}
              <div style={{ fontSize: 12, color: '#475569', lineHeight: 1.6, marginBottom: 14, fontWeight: 500 }}>
                {promo.description || 'เริ่มต้นง่าย เลือกสคริปต์ที่ชอบ ชวนเพื่อนมาสืบสวน...'}
              </div>

              {/* Action Button */}
              <div style={{
                background: 'linear-gradient(135deg, var(--crimson-500) 0%, var(--crimson-600) 100%)',
                color: '#fff', fontSize: 11.5, fontWeight: 800, letterSpacing: '0.12em',
                textTransform: 'uppercase', padding: '10px 18px', borderRadius: 8,
                display: 'inline-flex', alignItems: 'center', gap: 8, width: 'fit-content',
                boxShadow: '0 4px 14px rgba(198,36,25,0.3)',
              }}>
                <span>{promo.buttonText || 'จองรอบรับสิทธิ์เลย'}</span>
                <i className="fas fa-arrow-right" style={{ fontSize: 10 }} />
              </div>
            </div>

            {/* New Games Spotlight Preview Card (up to 5 games) */}
            <div style={{
              background: '#ffffff',
              borderRadius: 16, border: '1px solid #e2e8f0',
              padding: '20px', position: 'relative', overflow: 'hidden',
              boxShadow: '0 6px 20px rgba(0,0,0,0.06)',
            }}>
              <div style={{ position: 'absolute', top: 0, left: 0, right: 0, height: 3, background: 'linear-gradient(90deg, #f59e0b, transparent 70%)' }} />

              {/* Eyebrow Pill */}
              <div style={{
                display: 'inline-flex', alignItems: 'center', gap: 6, padding: '4px 10px', borderRadius: 999,
                background: '#fef3c7', border: '1px solid #fde68a',
                color: '#b45309', fontSize: 10, fontWeight: 800, letterSpacing: '0.12em',
                textTransform: 'uppercase', marginBottom: 12, width: 'fit-content',
              }}>
                <span style={{ width: 5, height: 5, borderRadius: '50%', background: '#f59e0b', boxShadow: '0 0 6px #f59e0b', display: 'inline-block' }} />
                <span>NEW RELEASES · สคริปต์มาใหม่ล่าสุด</span>
              </div>

              {/* Heading */}
              <div style={{
                fontFamily: "'Bebas Neue',sans-serif", fontSize: 28, lineHeight: 1,
                textTransform: 'uppercase', color: '#0f172a', marginBottom: 4,
              }}>
                {selectedGamesList.length > 0 ? `${selectedGamesList.length} คดีใหม่ล่าสุด` : '5 คดีใหม่ล่าสุด'}
              </div>
              <div style={{ fontSize: 11.5, color: '#64748b', marginBottom: 14, fontWeight: 500 }}>
                คัดสรรสคริปต์ส่งตรงสู่เลานจ์ พร้อมเปิดแฟ้มสืบสวน
              </div>

              {/* Game Rows (up to 5) */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 360, overflowY: 'auto' }}>
                {selectedGamesList.length === 0 ? (
                  <div style={{ textAlign: 'center', padding: '20px 0', color: '#94a3b8', fontSize: 12 }}>
                    ยังไม่ได้เลือกเกมใหม่ (ระบบจะดึง 5 เกมล่าสุดจากคลังอัตโนมัติ)
                  </div>
                ) : (
                  selectedGamesList.map((g, idx) => {
                    const cover = promo.customCovers?.[g.id] || g.image || g.coverUrl
                    return (
                      <div
                        key={g.id}
                        style={{
                          display: 'flex', alignItems: 'center', gap: 10, padding: '8px 10px',
                          borderRadius: 8, background: '#f8fafc', border: '1px solid #e2e8f0',
                        }}
                      >
                        <div style={{ width: 36, height: 48, borderRadius: 5, overflow: 'hidden', background: '#e2e8f0', flexShrink: 0, position: 'relative' }}>
                          {cover && <img src={convertImg(cover, 200)} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />}
                          <span style={{ position: 'absolute', top: 2, left: 2, background: 'var(--crimson-500)', color: '#fff', fontSize: 7.5, fontWeight: 900, padding: '1px 4px', borderRadius: 3 }}>
                            #{idx + 1}
                          </span>
                        </div>
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ fontSize: 12.5, fontWeight: 800, color: '#0f172a', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            {g.title || g.name}
                          </div>
                          <div style={{ fontSize: 10.5, color: '#64748b', marginTop: 2, fontWeight: 600 }}>
                            {g.players} คน · {g.difficulty}
                          </div>
                        </div>
                        <div style={{ fontFamily: "'Bebas Neue',sans-serif", fontSize: 16, color: '#0f172a' }}>
                          ฿{g.fullPrice ?? g.price}
                        </div>
                      </div>
                    )
                  })
                )}
              </div>
            </div>

          </div>
        </div>

      </div>

      {/* ── Bottom Save Action Bar ── */}
      <button
        className="adm-btn-red"
        style={{
          width: '100%', padding: '16px', fontSize: '15px', fontWeight: 800,
          borderRadius: 14, marginTop: 10, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 10,
          boxShadow: '0 8px 24px rgba(229,9,20,0.3)',
        }}
        onClick={save}
        disabled={saving}
      >
        {saving ? <span className="spinner-sm" /> : <><i className="fas fa-save" /> บันทึกโปรโมชั่นและเกมใหม่ (${selectedGamesList.length} / ${MAX_NEW_GAMES} สล็อต)</>}
      </button>

    </div>
  )
}

// ─── Random Wheel Tab ────────────────────────────────────────────────────────
function RandomWheelTab({ showToast, members = [] }) {
  const [config, setConfig] = useState({
    lockedWinnerId: null,
    removedUserIds: [],
    oneShotLock: true,
    removeWinnerMode: 'ask',
    dateFilter: 'all',
  })
  const [playHistory, setPlayHistory] = useState([])
  const [payments, setPayments] = useState([])
  const [winnerHistory, setWinnerHistory] = useState([])
  const [selectedLockedId, setSelectedLockedId] = useState('')
  const [savingLock, setSavingLock] = useState(false)
  const [triggeringSpin, setTriggeringSpin] = useState(false)
  const [search, setSearch] = useState('')
  const [selectedUserForHistory, setSelectedUserForHistory] = useState(null)
  const [showHistoryModal, setShowHistoryModal] = useState(false)

  useEffect(() => {
    // 1. Live config
    const unsubConf = onSnapshot(doc(db, 'wheelSettings', 'config'), (snap) => {
      if (snap.exists()) {
        const d = snap.data()
        setConfig(prev => ({ ...prev, ...d }))
        setSelectedLockedId(d.lockedWinnerId || '')
      }
    })

    // 2. Play history
    const unsubPh = onSnapshot(collection(db, 'playHistory'), (snap) => {
      setPlayHistory(snap.docs.map(d => ({ id: d.id, ...d.data() })))
    })

    // 2.5 Payments
    const unsubPay = onSnapshot(collection(db, 'payments'), (snap) => {
      setPayments(snap.docs.map(d => ({ id: d.id, ...d.data() })))
    })

    // 3. Winner history
    const qWin = query(collection(db, 'wheelHistory'), orderBy('wonAt', 'desc'), limit(50))
    const unsubWin = onSnapshot(qWin, (snap) => {
      setWinnerHistory(snap.docs.map(d => ({ id: d.id, ...d.data() })))
    })

    return () => {
      unsubConf()
      unsubPh()
      unsubPay()
      unsubWin()
    }
  }, [])

  // Combine & Deduplicate Play Records
  const allPlayRecords = useMemo(() => {
    const records = []
    const seenKeys = new Set()

    playHistory.forEach(ph => {
      const pDate = ph.playedAt?.toDate ? ph.playedAt.toDate() : (ph.playedAt ? new Date(ph.playedAt) : new Date())
      const uid = ph.userId || ph.userName || 'unknown'
      const key = `${uid}_${ph.scriptId || ph.scriptTitle}_${pDate.toDateString()}`
      seenKeys.add(key)
      records.push({
        id: ph.id,
        userId: uid,
        userName: ph.userName || 'ลูกค้า',
        userAvatar: ph.userAvatar || '',
        scriptId: ph.scriptId || '',
        scriptTitle: ph.scriptTitle || 'เกมสืบคดี',
        character: ph.character || '',
        dm: ph.dm || '',
        room: ph.room || '',
        playedAt: pDate,
        recordedBy: ph.recordedBy || '',
        source: 'playHistory',
      })
    })

    payments.forEach(pm => {
      const pDate = pm.paidAt?.toDate ? pm.paidAt.toDate() : (pm.paidAt ? new Date(pm.paidAt) : pm.createdAt?.toDate ? pm.createdAt.toDate() : new Date())
      const members = Array.isArray(pm.members) ? pm.members : []
      members.forEach(m => {
        const uid = m.uid || m.name || 'unknown'
        const key = `${uid}_${pm.scriptId || pm.scriptTitle}_${pDate.toDateString()}`
        if (!seenKeys.has(key)) {
          seenKeys.add(key)
          records.push({
            id: `pay_${pm.id}_${uid}`,
            userId: uid,
            userName: m.name || 'ลูกค้า',
            userAvatar: m.avatar || '',
            scriptId: pm.scriptId || '',
            scriptTitle: pm.scriptTitle || 'เกมสืบคดี',
            character: m.character || '',
            dm: pm.dm || '',
            room: pm.room || pm.sessionLabel || '',
            playedAt: pDate,
            recordedBy: 'POS Checkout',
            source: 'payment',
          })
        }
      })
    })

    return records.sort((a, b) => b.playedAt.getTime() - a.playedAt.getTime())
  }, [playHistory, payments])

  // Aggregate user play counts
  const candidates = useMemo(() => {
    const userPlays = {}
    const userDetails = {}

    const memMap = {}
    members.forEach(m => { memMap[m.id] = m })

    allPlayRecords.forEach(ph => {
      const uid = ph.userId || ph.userName || 'unknown'
      userPlays[uid] = (userPlays[uid] || 0) + 1
      if (!userDetails[uid]) {
        userDetails[uid] = {
          id: uid,
          name: ph.userName || 'ลูกค้า',
          avatar: ph.userAvatar || '',
        }
      }
    })

    Object.keys(userPlays).forEach(uid => {
      const mem = memMap[uid]
      if (mem) {
        userDetails[uid] = {
          ...userDetails[uid],
          name: mem.nickname || mem.firstname || mem.name || userDetails[uid].name,
          fullName: [mem.firstname, mem.lastname].filter(Boolean).join(' ') || mem.name || '',
          avatar: mem.pictureUrl || userDetails[uid].avatar,
          tel_no: mem.tel_no || '',
        }
      }
    })

    const removedSet = new Set(config.removedUserIds || [])

    const list = Object.keys(userPlays).map(uid => {
      const details = userDetails[uid]
      return {
        id: uid,
        name: details.name,
        fullName: details.fullName,
        avatar: details.avatar,
        tel_no: details.tel_no,
        tickets: userPlays[uid],
        isRemoved: removedSet.has(uid),
      }
    })

    const activeList = list.filter(c => !c.isRemoved)
    const totalTickets = activeList.reduce((s, c) => s + c.tickets, 0)

    return list.map(c => ({
      ...c,
      chance: totalTickets > 0 && !c.isRemoved ? ((c.tickets / totalTickets) * 100).toFixed(1) : 0,
    })).sort((a, b) => b.tickets - a.tickets)
  }, [allPlayRecords, members, config.removedUserIds])

  const userHistoryList = useMemo(() => {
    if (!selectedUserForHistory) return []
    const targetId = selectedUserForHistory.id
    const targetName = selectedUserForHistory.name
    return allPlayRecords.filter(r => r.userId === targetId || (targetName && r.userName === targetName))
  }, [allPlayRecords, selectedUserForHistory])

  const activeCandidates = useMemo(() => candidates.filter(c => !c.isRemoved), [candidates])
  const removedCandidates = useMemo(() => candidates.filter(c => c.isRemoved), [candidates])
  const totalActiveTickets = useMemo(() => activeCandidates.reduce((s, c) => s + c.tickets, 0), [activeCandidates])

  const lockedCandidate = useMemo(() => {
    return candidates.find(c => c.id === config.lockedWinnerId)
  }, [candidates, config.lockedWinnerId])

  // Save locked winner
  const handleSaveLock = async () => {
    setSavingLock(true)
    try {
      await updateDoc(doc(db, 'wheelSettings', 'config'), {
        lockedWinnerId: selectedLockedId || null,
        oneShotLock: config.oneShotLock !== false,
        updatedAt: serverTimestamp(),
      })
      showToast(selectedLockedId ? 'บันทึกการล็อคผลเรียบร้อยแล้ว' : 'ปลดล็อคการสุ่มแล้ว')
    } catch (e) {
      showToast('เกิดข้อผิดพลาด: ' + e.message, 'error')
    } finally {
      setSavingLock(false)
    }
  }

  // Clear lock
  const handleClearLock = async () => {
    setSelectedLockedId('')
    try {
      await updateDoc(doc(db, 'wheelSettings', 'config'), {
        lockedWinnerId: null,
        updatedAt: serverTimestamp(),
      })
      showToast('ปลดล็อคการสุ่มเรียบร้อยแล้ว')
    } catch (e) {
      showToast('เกิดข้อผิดพลาด: ' + e.message, 'error')
    }
  }

  // Toggle one-shot lock
  const handleToggleOneShot = async (val) => {
    try {
      await updateDoc(doc(db, 'wheelSettings', 'config'), {
        oneShotLock: val,
        updatedAt: serverTimestamp(),
      })
      showToast('อัปเดตการตั้งค่าแล้ว')
    } catch (e) {
      showToast('เกิดข้อผิดพลาด: ' + e.message, 'error')
    }
  }

  // Update removeWinnerMode
  const handleUpdateRemoveMode = async (mode) => {
    try {
      await updateDoc(doc(db, 'wheelSettings', 'config'), {
        removeWinnerMode: mode,
        updatedAt: serverTimestamp(),
      })
      showToast('อัปเดตการจัดการผู้ชนะแล้ว')
    } catch (e) {
      showToast('เกิดข้อผิดพลาด: ' + e.message, 'error')
    }
  }

  // Trigger remote spin
  const handleTriggerSpin = async () => {
    if (!window.confirm('ต้องการสั่งหมุนวงล้อไปยังหน้าจอแสดงผล (/random) ทันทีใช่หรือไม่?')) return
    setTriggeringSpin(true)
    try {
      await updateDoc(doc(db, 'wheelSettings', 'config'), {
        spinCommand: {
          id: 'spin_' + Date.now(),
          timestamp: Date.now(),
          trigger: true,
          targetWinnerId: config.lockedWinnerId || null,
        },
        updatedAt: serverTimestamp(),
      })
      showToast('ส่งคำสั่งหมุนวงล้อเรียบร้อยแล้ว')
    } catch (e) {
      showToast('ส่งคำสั่งไม่สำเร็จ: ' + e.message, 'error')
    } finally {
      setTriggeringSpin(false)
    }
  }

  // Remove or Restore user
  const handleToggleRemove = async (userId, shouldRemove) => {
    try {
      const current = Array.isArray(config.removedUserIds) ? config.removedUserIds : []
      const updated = shouldRemove ? [...current, userId] : current.filter(id => id !== userId)
      await updateDoc(doc(db, 'wheelSettings', 'config'), {
        removedUserIds: updated,
        updatedAt: serverTimestamp(),
      })
      showToast(shouldRemove ? 'นำออกจากวงล้อแล้ว' : 'คืนสิทธิ์เข้าวงล้อแล้ว')
    } catch (e) {
      showToast('เกิดข้อผิดพลาด: ' + e.message, 'error')
    }
  }

  // Restore all
  const handleRestoreAll = async () => {
    if (!window.confirm('ต้องการคืนสิทธิ์รายชื่อที่ถูกลบทั้งหมดกลับเข้าวงล้อใช่หรือไม่?')) return
    try {
      await updateDoc(doc(db, 'wheelSettings', 'config'), {
        removedUserIds: [],
        updatedAt: serverTimestamp(),
      })
      showToast('คืนสิทธิ์ให้ทุกคนเรียบร้อยแล้ว')
    } catch (e) {
      showToast('เกิดข้อผิดพลาด: ' + e.message, 'error')
    }
  }

  const filteredCandidates = activeCandidates.filter(c =>
    !search || c.name.toLowerCase().includes(search.toLowerCase()) || (c.fullName && c.fullName.toLowerCase().includes(search.toLowerCase()))
  )

  return (
    <div style={{ maxWidth: 960, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 20 }}>
      {/* ── Header Card ── */}
      <div className="adm-card" style={{
        background: 'linear-gradient(135deg, rgba(198,36,25,0.12) 0%, rgba(200,160,80,0.08) 100%)',
        border: '1px solid rgba(198,36,25,0.3)',
      }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 14 }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
              <i className="fas fa-dice" style={{ fontSize: 20, color: 'var(--crimson-500)' }} />
              <h2 style={{ fontSize: 20, fontWeight: 900, margin: 0, color: 'var(--text-primary)' }}>
                วงล้อสุ่มผู้โชคดี (Lucky Wheel)
              </h2>
            </div>
            <div style={{ fontSize: 13, color: 'var(--text-tertiary)', lineHeight: 1.6 }}>
              คำนวณสิทธิ์ตามจำนวนครั้งที่ลูกค้าเล่นเกมอัตโนมัติ ยิ่งเล่นเยอะยิ่งมีชื่อในวงล้อเยอะ
            </div>
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <a
              href="/random"
              target="_blank"
              rel="noopener noreferrer"
              className="adm-btn-red"
              style={{
                textDecoration: 'none', display: 'inline-flex', alignItems: 'center', gap: 6,
                padding: '9px 16px', fontSize: 13,
              }}
            >
              <i className="fas fa-external-link-alt" /> เปิดหน้าวงล้อ (/random)
            </a>
            <button
              onClick={handleTriggerSpin}
              disabled={triggeringSpin || activeCandidates.length === 0}
              className="adm-btn-red"
              style={{
                background: 'linear-gradient(135deg, #c8a050, #9a1c13)',
                borderColor: '#c8a050',
                display: 'inline-flex', alignItems: 'center', gap: 6,
                padding: '9px 16px', fontSize: 13, cursor: 'pointer',
              }}
            >
              <i className={`fas ${triggeringSpin ? 'fa-spinner fa-spin' : 'fa-play-circle'}`} />
              <span>สั่งหมุนจอแสดงผลทันที</span>
            </button>
          </div>
        </div>
      </div>

      {/* ── CARD 1: ล็อคผลการสุ่ม (Rigged Winner Settings) ── */}
      <div className="adm-card" style={{
        border: `1px solid ${config.lockedWinnerId ? 'rgba(239,68,68,0.45)' : 'var(--border-default)'}`,
      }}>
        <div className="adm-card-title" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <i className="fas fa-user-secret" style={{ color: config.lockedWinnerId ? '#ef4444' : '#c8a050', fontSize: 16 }} />
            <span>ระบบล็อคผลการสุ่ม (Rigged Winner)</span>
          </div>

          <span style={{
            fontSize: 11, fontWeight: 800, padding: '3px 10px', borderRadius: 12,
            background: config.lockedWinnerId ? 'rgba(239,68,68,0.15)' : 'rgba(34,197,94,0.15)',
            border: `1px solid ${config.lockedWinnerId ? 'rgba(239,68,68,0.35)' : 'rgba(34,197,94,0.35)'}`,
            color: config.lockedWinnerId ? '#ef4444' : '#22c55e',
          }}>
            {config.lockedWinnerId ? 'มีการล็อคผล' : 'สุ่มตามธรรมชาติ (Fair)'}
          </span>
        </div>

        {/* Current status banner */}
        {config.lockedWinnerId ? (
          <div style={{
            padding: '12px 16px', borderRadius: 10, marginBottom: 16,
            background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.3)',
            display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10,
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <div style={{
                width: 36, height: 36, borderRadius: '50%', background: '#ef4444',
                color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center',
                fontWeight: 900, fontSize: 14, overflow: 'hidden',
              }}>
                {lockedCandidate?.avatar ? (
                  <img src={lockedCandidate.avatar} alt="" referrerPolicy="no-referrer" onError={e => e.currentTarget.style.display = 'none'} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                ) : (
                  (lockedCandidate?.name || '?')[0]
                )}
              </div>
              <div>
                <div style={{ fontSize: 14, fontWeight: 800, color: '#ef4444' }}>
                  <i className="fas fa-lock" style={{ marginRight: 4, color: '#ef4444' }} /> ล็อคให้: {lockedCandidate?.name || config.lockedWinnerId}
                </div>
                <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
                  การหมุนรอบถัดไปจะตกที่คนนี้แน่นอน (สิทธิ์: {lockedCandidate?.tickets || 0} ครั้ง, โอกาส: {lockedCandidate?.chance || 0}%)
                </div>
              </div>
            </div>

            <button
              onClick={handleClearLock}
              className="adm-btn-red"
              style={{
                background: 'rgba(239,68,68,0.2)', borderColor: '#ef4444', color: '#ef4444',
                padding: '6px 12px', fontSize: 12, cursor: 'pointer',
              }}
            >
              <i className="fas fa-unlock" style={{ marginRight: 5 }} /> ปลดล็อค
            </button>
          </div>
        ) : (
          <div style={{
            padding: '10px 14px', borderRadius: 10, marginBottom: 16,
            background: 'rgba(34,197,94,0.06)', border: '1px solid rgba(34,197,94,0.2)',
            fontSize: 12, color: '#22c55e', display: 'flex', alignItems: 'center', gap: 8,
          }}>
            <i className="fas fa-check-circle" />
            วงล้อทำงานแบบสุ่มตามสัดส่วนจำนวนครั้งที่เล่น (ไม่มีการล็อคผล)
          </div>
        )}

        {/* Lock selector form */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="form-group" style={{ margin: 0 }}>
            <label className="form-label" style={{ fontSize: 12, fontWeight: 700 }}>
              เลือกผู้ที่จะให้ชนะในรอบต่อไป:
            </label>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <select
                className="form-input"
                style={{ flex: 1, minWidth: 240 }}
                value={selectedLockedId}
                onChange={e => setSelectedLockedId(e.target.value)}
              >
                <option value="">-- ไม่ล็อคผล (สุ่มตามปกติ) --</option>
                {activeCandidates.map(c => (
                  <option key={c.id} value={c.id}>
                    <i className="fas fa-lock" style={{ marginRight: 4, color: '#ef4444' }} /> {c.name} ({c.tickets} ครั้ง · {c.chance}%)
                  </option>
                ))}
              </select>

              <button
                onClick={handleSaveLock}
                disabled={savingLock}
                className="adm-btn-red"
                style={{ padding: '8px 18px', fontSize: 13, cursor: 'pointer' }}
              >
                {savingLock ? 'กำลังบันทึก...' : 'บันทึกการล็อค'}
              </button>
            </div>
          </div>

          {/* One-shot lock checkbox */}
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontSize: 13, color: 'var(--text-secondary)' }}>
            <input
              type="checkbox"
              checked={config.oneShotLock !== false}
              onChange={e => handleToggleOneShot(e.target.checked)}
              style={{ accentColor: 'var(--crimson-500)', width: 16, height: 16 }}
            />
            <span>ปลดล็อคอัตโนมัติหลังจากหมุนจบ 1 รอบ (แนะนำ เพื่อความแนบเนียน)</span>
          </label>
        </div>
      </div>

      {/* ── CARD 2: การจัดการชื่อที่สุ่มได้แล้ว (Post-Win Management) ── */}
      <div className="adm-card">
        <div className="adm-card-title" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <i className="fas fa-cog" style={{ color: 'var(--crimson-500)' }} />
            <span>การจัดการเมื่อสุ่มได้ผู้โชคดี (Post-Win Management)</span>
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            {[
              { key: 'ask', label: 'ถามทุกครั้งหลังสุ่มเสร็จ (แนะนำ)', desc: 'ให้ผู้คุมเลือกว่าจะเก็บหรือลบชื่อผู้ชนะบนหน้าจอ' },
              { key: 'auto_remove', label: 'ลบชื่อออกจากวงล้ออัตโนมัติ', desc: 'ผู้ชนะจะไม่ถูกนำมาสุ่มซ้ำในรอบถัดไป' },
              { key: 'auto_keep', label: 'เก็บชื่อไว้ในวงล้ออัตโนมัติ', desc: 'ผู้ชนะยังมีสิทธิ์ได้รางวัลในรอบต่อไป' },
            ].map(opt => (
              <label
                key={opt.key}
                style={{
                  flex: 1, minWidth: 200, padding: '12px 14px', borderRadius: 10,
                  border: `1.5px solid ${config.removeWinnerMode === opt.key ? 'var(--crimson-500)' : 'var(--border-default)'}`,
                  background: config.removeWinnerMode === opt.key ? 'rgba(198,36,25,0.06)' : 'var(--surface-card)',
                  cursor: 'pointer', display: 'flex', flexDirection: 'column', gap: 4,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 800 }}>
                  <input
                    type="radio"
                    name="removeWinnerMode"
                    value={opt.key}
                    checked={(config.removeWinnerMode || 'ask') === opt.key}
                    onChange={() => handleUpdateRemoveMode(opt.key)}
                    style={{ accentColor: 'var(--crimson-500)' }}
                  />
                  <span>{opt.label}</span>
                </div>
                <div style={{ fontSize: 11, color: 'var(--text-tertiary)', paddingLeft: 22 }}>
                  {opt.desc}
                </div>
              </label>
            ))}
          </div>

          {/* List of currently removed candidates */}
          <div style={{ marginTop: 10, paddingTop: 14, borderTop: '1px solid var(--border-default)' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
              <div style={{ fontSize: 13, fontWeight: 800, color: 'var(--text-secondary)' }}>
                รายชื่อที่ถูกลบออกจากวงล้อ ({removedCandidates.length})
              </div>
              {removedCandidates.length > 0 && (
                <button
                  onClick={handleRestoreAll}
                  className="adm-btn-red"
                  style={{
                    background: 'none', border: '1px solid var(--border-strong)',
                    color: 'var(--text-secondary)', padding: '4px 10px', fontSize: 11,
                  }}
                >
                  <i className="fas fa-undo" style={{ marginRight: 4 }} /> คืนสิทธิ์ทุกคน
                </button>
              )}
            </div>

            {removedCandidates.length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--text-tertiary)', fontStyle: 'italic' }}>
                ไม่มีรายชื่อที่ถูกลบออก (ทุกคนมีสิทธิ์ในวงล้อตามปกติ)
              </div>
            ) : (
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {removedCandidates.map(c => (
                  <div
                    key={c.id}
                    style={{
                      display: 'inline-flex', alignItems: 'center', gap: 8,
                      padding: '5px 10px', borderRadius: 8,
                      background: 'rgba(239,68,68,0.08)', border: '1px solid rgba(239,68,68,0.25)',
                      fontSize: 12,
                    }}
                  >
                    <span>{c.name}</span>
                    <button
                      onClick={() => handleToggleRemove(c.id, false)}
                      title="คืนสิทธิ์กลับเข้าวงล้อ"
                      style={{
                        background: 'none', border: 'none', color: '#22c55e',
                        cursor: 'pointer', padding: '0 2px', fontSize: 12,
                      }}
                    >
                      <i className="fas fa-plus-circle" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* ── CARD 3: รายชื่อผู้มีสิทธิ์ในวงล้อ (Candidate Roster) ── */}
      <div className="adm-card">
        <div className="adm-card-title" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10, marginBottom: 14 }}>
          <div>
            <span>รายชื่อผู้มีสิทธิ์ในวงล้อ ({activeCandidates.length} คน · รวม {totalActiveTickets} สิทธิ์)</span>
          </div>

          <input
            type="text"
            placeholder="ค้นหาชื่อผู้เล่น..."
            value={search}
            onChange={e => setSearch(e.target.value)}
            className="form-input"
            style={{ width: 180, padding: '6px 12px', fontSize: 12 }}
          />
        </div>

        {filteredCandidates.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '30px 0', color: 'var(--text-tertiary)', fontSize: 13 }}>
            ยังไม่มีรายชื่อผู้เล่นที่บันทึกประวัติการเล่น
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13, textAlign: 'left' }}>
              <thead>
                <tr style={{ borderBottom: '1px solid var(--border-default)', color: 'var(--text-tertiary)', fontSize: 11, textTransform: 'uppercase' }}>
                  <th style={{ padding: '8px 12px' }}>#</th>
                  <th style={{ padding: '8px 12px' }}>ผู้เล่น</th>
                  <th style={{ padding: '8px 12px' }}>จำนวนครั้งที่เล่น (สิทธิ์)</th>
                  <th style={{ padding: '8px 12px' }}>โอกาส (%)</th>
                  <th style={{ padding: '8px 12px' }}>สถานะ</th>
                  <th style={{ padding: '8px 12px', textAlign: 'right' }}>การกระทำ</th>
                </tr>
              </thead>
              <tbody>
                {filteredCandidates.map((c, idx) => (
                  <tr
                    key={c.id}
                    style={{
                      borderBottom: '1px solid var(--border-default)',
                      background: config.lockedWinnerId === c.id ? 'rgba(239,68,68,0.06)' : 'transparent',
                    }}
                  >
                    <td style={{ padding: '10px 12px', fontWeight: 800, color: 'var(--text-tertiary)' }}>
                      {idx + 1}
                    </td>
                    <td style={{ padding: '10px 12px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
                        <div style={{
                          width: 28, height: 28, borderRadius: '50%', background: 'var(--crimson-500)',
                          color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center',
                          fontSize: 11, fontWeight: 900, overflow: 'hidden', flexShrink: 0,
                        }}>
                          {c.avatar ? (
                            <img src={c.avatar} alt="" referrerPolicy="no-referrer" onError={e => e.currentTarget.style.display = 'none'} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                          ) : (
                            c.name[0]
                          )}
                        </div>
                        <div>
                          <div style={{ fontWeight: 700, color: 'var(--text-primary)' }}>{c.name}</div>
                          {c.fullName && c.fullName !== c.name && (
                            <div style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>{c.fullName}</div>
                          )}
                        </div>
                      </div>
                    </td>
                    <td style={{ padding: '10px 12px', fontWeight: 800 }}>
                      <span style={{
                        padding: '3px 8px', borderRadius: 6,
                        background: 'rgba(200,160,80,0.12)', color: '#c8a050',
                      }}>
                        <i className="fas fa-ticket-alt" style={{ marginRight: 4, color: '#fbbf24' }} /> {c.tickets} ครั้ง
                      </span>
                    </td>
                    <td style={{ padding: '10px 12px', fontWeight: 800, color: 'var(--text-secondary)' }}>
                      {c.chance}%
                    </td>
                    <td style={{ padding: '10px 12px' }}>
                      {config.lockedWinnerId === c.id ? (
                        <span style={{ fontSize: 11, fontWeight: 800, color: '#ef4444', background: 'rgba(239,68,68,0.15)', padding: '2px 7px', borderRadius: 6 }}>
                          <i className="fas fa-lock" style={{ marginRight: 4 }} /> ล็อครอบนี้
                        </span>
                      ) : (
                        <span style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>ปกติ</span>
                      )}
                    </td>
                    <td style={{ padding: '10px 12px', textAlign: 'right' }}>
                      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                        <button
                          onClick={() => {
                            setSelectedUserForHistory(c)
                            setShowHistoryModal(true)
                          }}
                          title="ดูประวัติการเล่น"
                          style={{
                            padding: '4px 8px', borderRadius: 6,
                            background: 'rgba(200,160,80,0.12)', color: '#c8a050',
                            border: '1px solid rgba(200,160,80,0.3)',
                            fontSize: 11, fontWeight: 700, cursor: 'pointer',
                            display: 'flex', alignItems: 'center', gap: 4,
                          }}
                        >
                          <i className="fas fa-history" style={{ marginRight: 4 }} /> ประวัติ
                        </button>
                        <button
                          onClick={() => {
                            setSelectedLockedId(c.id)
                            updateDoc(doc(db, 'wheelSettings', 'config'), {
                              lockedWinnerId: c.id,
                              updatedAt: serverTimestamp(),
                            }).then(() => showToast(`ล็อคผลให้ ${c.name} แล้ว`))
                          }}
                          title="ล็อคให้คนนี้ชนะรอบต่อไป"
                          style={{
                            padding: '4px 8px', borderRadius: 6,
                            background: config.lockedWinnerId === c.id ? '#ef4444' : 'rgba(239,68,68,0.1)',
                            color: config.lockedWinnerId === c.id ? '#fff' : '#ef4444',
                            border: '1px solid rgba(239,68,68,0.3)',
                            fontSize: 11, fontWeight: 700, cursor: 'pointer',
                          }}
                        >
                          ล็อคคนนี้
                        </button>
                        <button
                          onClick={() => handleToggleRemove(c.id, true)}
                          title="ลบออกจากวงล้อ"
                          style={{
                            padding: '4px 8px', borderRadius: 6,
                            background: 'none', color: 'var(--text-tertiary)',
                            border: '1px solid var(--border-default)',
                            fontSize: 11, cursor: 'pointer',
                          }}
                        >
                          ลบออก
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* ── CARD 4: ประวัติการสุ่ม (Winner History) ── */}
      <div className="adm-card">
        <div className="adm-card-title" style={{ marginBottom: 14 }}>
          <span>ประวัติผู้โชคดีล่าสุด ({winnerHistory.length})</span>
        </div>

        {winnerHistory.length === 0 ? (
          <div style={{ fontSize: 12, color: 'var(--text-tertiary)', fontStyle: 'italic', padding: '10px 0' }}>
            ยังไม่มีประวัติการสุ่ม
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {winnerHistory.map(w => {
              const dStr = w.wonAt?.toDate ? w.wonAt.toDate().toLocaleString('th-TH') : ''
              return (
                <div
                  key={w.id}
                  style={{
                    display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                    padding: '9px 12px', borderRadius: 8,
                    background: 'var(--surface-page)', border: '1px solid var(--border-default)',
                    fontSize: 12,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <i className="fas fa-crown" style={{ fontSize: 14, color: '#f59e0b' }} />
                    <strong style={{ color: 'var(--text-primary)' }}>{w.winnerName}</strong>
                    <span style={{ color: 'var(--text-tertiary)' }}>({w.tickets} สิทธิ์ · {w.chance}%)</span>
                  </div>
                  <div style={{ color: 'var(--text-tertiary)', fontSize: 11 }}>
                    {dStr}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* ── PLAYER HISTORY MODAL FOR ADMIN ── */}
      {showHistoryModal && selectedUserForHistory && (
        <div style={{
          position: 'fixed',
          inset: 0,
          background: 'rgba(0,0,0,0.7)',
          backdropFilter: 'blur(6px)',
          zIndex: 1000,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 16,
        }}>
          <div style={{
            background: 'var(--surface-modal, #1e1e2d)',
            border: '1px solid var(--border-default, rgba(255,255,255,0.15))',
            borderRadius: 16,
            maxWidth: 520,
            width: '100%',
            maxHeight: '85vh',
            display: 'flex',
            flexDirection: 'column',
            boxShadow: '0 20px 60px rgba(0,0,0,0.7)',
            overflow: 'hidden',
          }}>
            {/* Modal Header */}
            <div style={{
              padding: '16px 20px',
              borderBottom: '1px solid var(--border-default, rgba(255,255,255,0.1))',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <div style={{
                  width: 38, height: 38, borderRadius: '50%',
                  background: 'var(--crimson-500, #c62419)', overflow: 'hidden',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  fontSize: 14, fontWeight: 900, color: '#fff',
                }}>
                  {selectedUserForHistory.avatar ? (
                    <img src={selectedUserForHistory.avatar} alt="" referrerPolicy="no-referrer" onError={e => e.currentTarget.style.display = 'none'} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                  ) : (
                    (selectedUserForHistory.name || 'U')[0]
                  )}
                </div>
                <div>
                  <div style={{ fontSize: 16, fontWeight: 800, color: 'var(--text-primary, #fff)' }}>
                    {selectedUserForHistory.name}
                  </div>
                  {selectedUserForHistory.fullName && selectedUserForHistory.fullName !== selectedUserForHistory.name && (
                    <div style={{ fontSize: 12, color: 'var(--text-tertiary, #888)' }}>
                      {selectedUserForHistory.fullName}
                    </div>
                  )}
                </div>
              </div>

              <button
                onClick={() => setShowHistoryModal(false)}
                style={{ background: 'none', border: 'none', color: 'var(--text-tertiary, #888)', fontSize: 18, cursor: 'pointer' }}
              >
                <i className="fas fa-times" />
              </button>
            </div>

            {/* Summary Bar */}
            <div style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(3, 1fr)',
              gap: 8,
              padding: '12px 18px',
              background: 'rgba(0,0,0,0.2)',
              borderBottom: '1px solid var(--border-default, rgba(255,255,255,0.06))',
              textAlign: 'center',
            }}>
              <div>
                <div style={{ fontSize: 11, color: 'var(--text-tertiary, #888)' }}>เล่นที่ร้านทั้งหมด</div>
                <div style={{ fontSize: 16, fontWeight: 900, color: '#fbbf24' }}>
                  {userHistoryList.length} ครั้ง
                </div>
              </div>
              <div style={{ borderLeft: '1px solid rgba(255,255,255,0.08)', borderRight: '1px solid rgba(255,255,255,0.08)' }}>
                <div style={{ fontSize: 11, color: 'var(--text-tertiary, #888)' }}>สิทธิ์ในวงล้อ</div>
                <div style={{ fontSize: 16, fontWeight: 900, color: '#4ade80' }}>
                  {candidates.find(c => c.id === selectedUserForHistory.id)?.tickets || userHistoryList.length} สิทธิ์
                </div>
              </div>
              <div>
                <div style={{ fontSize: 11, color: 'var(--text-tertiary, #888)' }}>โอกาสชนะ</div>
                <div style={{ fontSize: 16, fontWeight: 900, color: '#60a5fa' }}>
                  {candidates.find(c => c.id === selectedUserForHistory.id)?.chance || 0}%
                </div>
              </div>
            </div>

            {/* List */}
            <div style={{
              flex: 1,
              overflowY: 'auto',
              padding: '16px 20px',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}>
              <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-tertiary, #aaa)' }}>
                รายการการเล่นที่บันทึกไว้ ({userHistoryList.length} รายการ)
              </div>
              {userHistoryList.length === 0 ? (
                <div style={{ textAlign: 'center', padding: '30px 0', color: 'var(--text-tertiary, #777)', fontSize: 13 }}>
                  ไม่มีประวัติการเล่นเกมที่บันทึกในระบบ
                </div>
              ) : (
                userHistoryList.map((item, idx) => {
                  const dStr = item.playedAt ? (item.playedAt.toLocaleString ? item.playedAt.toLocaleString('th-TH') : String(item.playedAt)) : '-'
                  return (
                    <div
                      key={item.id || idx}
                      style={{
                        padding: '10px 12px',
                        borderRadius: 8,
                        background: 'var(--surface-page, rgba(255,255,255,0.03))',
                        border: '1px solid var(--border-default, rgba(255,255,255,0.06))',
                        fontSize: 12,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
                        <strong style={{ color: 'var(--text-primary, #fff)', fontSize: 13 }}>
                          <i className="fas fa-gamepad" style={{ marginRight: 4, color: '#60a5fa' }} /> {item.scriptTitle}
                        </strong>
                        <span style={{
                          fontSize: 10, padding: '2px 6px', borderRadius: 4,
                          background: item.source === 'payment' ? 'rgba(59,130,246,0.15)' : 'rgba(16,185,129,0.15)',
                          color: item.source === 'payment' ? '#60a5fa' : '#34d399',
                        }}>
                          {item.source === 'payment' ? 'เช็คบิลหน้าร้าน' : 'บันทึกการเล่น'}
                        </span>
                      </div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 12px', color: 'var(--text-secondary, #aaa)', marginBottom: 4 }}>
                        {item.character && <span>บท: <strong style={{ color: '#fff' }}>{item.character}</strong></span>}
                        {item.dm && <span>DM: <strong style={{ color: '#fff' }}>{item.dm}</strong></span>}
                        {item.room && <span>ห้อง: {item.room}</span>}
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--text-tertiary, #777)' }}>
                        <i className="fas fa-clock" style={{ marginRight: 4, color: '#a78bfa' }} /> {dStr}
                      </div>
                    </div>
                  )
                })
              )}
            </div>

            {/* Footer */}
            <div style={{
              padding: '12px 20px',
              borderTop: '1px solid var(--border-default, rgba(255,255,255,0.1))',
              display: 'flex',
              justifyContent: 'flex-end',
            }}>
              <button
                onClick={() => setShowHistoryModal(false)}
                className="btn-secondary"
                style={{ padding: '6px 14px', fontSize: 12 }}
              >
                ปิด
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// ─── Data Management Tab ─────────────────────────────────────────────────────
function DataTab({ showToast }) {
  const [confirm, setConfirm] = useState('')
  const [deleting, setDeleting] = useState(null) // 'payments' | 'orders' | 'all' | null
  const [modal, setModal] = useState(null)        // same values

  const deleteCollection = async (colName) => {
    const snap = await getDocs(collection(db, colName))
    const batches = []
    let batch = writeBatch(db)
    let count = 0
    snap.docs.forEach(d => {
      batch.delete(d.ref)
      count++
      if (count % 499 === 0) { batches.push(batch); batch = writeBatch(db) }
    })
    batches.push(batch)
    await Promise.all(batches.map(b => b.commit()))
    return snap.docs.length
  }

  const handleDelete = async (target) => {
    setDeleting(target)
    try {
      let total = 0
      if (target === 'payments'    || target === 'all') total += await deleteCollection('payments')
      if (target === 'orders'      || target === 'all') total += await deleteCollection('orders')
      if (target === 'playHistory' || target === 'all') total += await deleteCollection('playHistory')
      logSecurityEvent({
        eventType: 'DATA_COLLECTION_PURGED',
        severity: 'warning',
        details: `Administrator purged database target: ${target}. Total items removed: ${total}`,
        user: 'admin_dashboard'
      })
      showToast(`ลบแล้ว ${total} รายการ`)
    } catch (e) {
      showToast('เกิดข้อผิดพลาด: ' + e.message, 'error')
    } finally {
      setDeleting(null)
      setModal(null)
      setConfirm('')
    }
  }

  const WORD = 'ลบทั้งหมด'

  const ConfirmModal = ({ target, label }) => (
    <div style={{ position:'fixed', inset:0, background:'rgba(0,0,0,0.6)', zIndex:9999, display:'flex', alignItems:'center', justifyContent:'center', padding:20 }}
      onClick={e => e.target === e.currentTarget && setModal(null)}>
      <div style={{ background:'var(--surface-card)', borderRadius:16, padding:'28px 24px', width:'100%', maxWidth:400, border:'1px solid rgba(198,36,25,0.35)' }}>
        <div style={{ display:'flex', alignItems:'center', gap:10, marginBottom:16 }}>
          <i className="fas fa-exclamation-triangle" style={{ color:'var(--crimson-500)', fontSize:20 }} />
          <h3 style={{ margin:0, fontSize:16, fontWeight:800, color:'var(--text-primary)' }}>ยืนยันการลบ</h3>
        </div>
        <p style={{ fontSize:13, color:'var(--text-secondary)', lineHeight:1.7, marginBottom:18 }}>
          คุณกำลังจะ<strong style={{ color:'var(--crimson-500)' }}> {label} </strong>ออกจากระบบถาวร ข้อมูลจะไม่สามารถกู้คืนได้<br />
          พิมพ์ <strong>{WORD}</strong> เพื่อยืนยัน
        </p>
        <input
          style={{ width:'100%', padding:'10px 14px', borderRadius:8, border:'1px solid var(--border-default)', background:'var(--surface-page)', color:'var(--text-primary)', fontSize:14, fontFamily:"'Sarabun',sans-serif", marginBottom:16, outline:'none', boxSizing:'border-box' }}
          placeholder={WORD}
          value={confirm}
          onChange={e => setConfirm(e.target.value)}
          autoFocus
        />
        <div style={{ display:'flex', gap:10 }}>
          <button onClick={() => { setModal(null); setConfirm('') }}
            style={{ flex:1, padding:'11px', borderRadius:8, border:'1px solid var(--border-default)', background:'none', color:'var(--text-secondary)', cursor:'pointer', fontSize:13, fontWeight:700, fontFamily:"'Sarabun',sans-serif" }}>
            ยกเลิก
          </button>
          <button
            disabled={confirm !== WORD || !!deleting}
            onClick={() => handleDelete(target)}
            style={{ flex:1, padding:'11px', borderRadius:8, border:'none', background: confirm === WORD ? 'var(--crimson-500)' : 'var(--border-default)', color: confirm === WORD ? '#fff' : 'var(--text-tertiary)', cursor: confirm === WORD && !deleting ? 'pointer' : 'default', fontSize:13, fontWeight:800, fontFamily:"'Sarabun',sans-serif", transition:'background 0.18s' }}>
            {deleting ? <><i className="fas fa-spinner fa-spin" /> กำลังลบ...</> : 'ยืนยันลบ'}
          </button>
        </div>
      </div>
    </div>
  )

  const DangerRow = ({ icon, label, sub, target }) => (
    <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', gap:16, padding:'16px 0', borderBottom:'1px solid var(--border-default)', flexWrap:'wrap' }}>
      <div style={{ display:'flex', gap:12, alignItems:'flex-start' }}>
        <i className={`fas ${icon}`} style={{ color:'var(--crimson-500)', fontSize:16, marginTop:2 }} />
        <div>
          <div style={{ fontSize:14, fontWeight:700, color:'var(--text-primary)', marginBottom:3 }}>{label}</div>
          <div style={{ fontSize:12, color:'var(--text-tertiary)', lineHeight:1.6 }}>{sub}</div>
        </div>
      </div>
      <button
        onClick={() => { setConfirm(''); setModal(target) }}
        style={{ padding:'9px 18px', borderRadius:8, border:'1px solid rgba(198,36,25,0.4)', background:'rgba(198,36,25,0.08)', color:'var(--crimson-500)', cursor:'pointer', fontSize:12, fontWeight:800, fontFamily:"'Sarabun',sans-serif", whiteSpace:'nowrap', transition:'background 0.18s' }}
        onMouseEnter={e => e.currentTarget.style.background='rgba(198,36,25,0.16)'}
        onMouseLeave={e => e.currentTarget.style.background='rgba(198,36,25,0.08)'}>
        <i className="fas fa-trash-alt" style={{ marginRight:6 }} />ลบ
      </button>
    </div>
  )

  return (
    <div>
      <div className="adm-card" style={{ borderColor:'rgba(198,36,25,0.25)' }}>
        <div style={{ display:'flex', alignItems:'center', gap:10, marginBottom:6 }}>
          <i className="fas fa-exclamation-triangle" style={{ color:'var(--crimson-500)' }} />
          <div className="adm-card-title" style={{ margin:0 }}>Danger Zone</div>
        </div>
        <p style={{ fontSize:12, color:'var(--text-tertiary)', marginBottom:20, lineHeight:1.7 }}>
          การลบข้อมูลเป็นการถาวร ไม่สามารถกู้คืนได้ ควร Export Report ก่อนลบ
        </p>
        <DangerRow
          icon="fa-receipt"
          label="ลบประวัติการชำระเงินทั้งหมด"
          sub="ลบทุก document ใน collection payments  -  ประวัติการเล่นของสมาชิกทั้งหมดจะหายไป"
          target="payments"
        />
        <DangerRow
          icon="fa-shopping-cart"
          label="ลบออเดอร์ทั้งหมด"
          sub="ลบทุก document ใน collection orders  -  รายการสั่งอาหาร/เครื่องดื่มจะหายไป"
          target="orders"
        />
        <DangerRow
          icon="fa-history"
          label="ลบรายงานการเล่นทั้งหมด"
          sub="ลบทุก document ใน collection playHistory  -  log การสแกน QR และปิดออเดอร์ทั้งหมดจะหายไป"
          target="playHistory"
        />
        <DangerRow
          icon="fa-database"
          label="ลบข้อมูลทั้งหมด"
          sub="ลบ payments, orders และ playHistory พร้อมกันทีเดียว"
          target="all"
        />
      </div>

      {modal === 'payments'    && <ConfirmModal target="payments"    label="ลบประวัติการชำระเงินทั้งหมด" />}
      {modal === 'orders'      && <ConfirmModal target="orders"      label="ลบออเดอร์ทั้งหมด" />}
      {modal === 'playHistory' && <ConfirmModal target="playHistory" label="ลบรายงานการเล่นทั้งหมด" />}
      {modal === 'all'         && <ConfirmModal target="all"         label="ลบข้อมูลทั้งหมด" />}
    </div>
  )
}

// ─── Bookings Tab ─────────────────────────────────────────────────────────────
const ALL_ROOMS_ADMIN = [
  'Waiting Area 1', 'Waiting Area 2', '404 Bar', 'Japanese Room',
  'Chinese Room', 'Europe Room', 'Ghost Room', 'Projector Room',
  '5 Floor', 'Yang', 'Chinese DM', 'Thai DM',
]

const STATUS_LABELS_B = {
  pending: 'รอยืนยัน',
  confirmed: 'ยืนยันแล้ว',
  locked: 'ล็อกห้อง',
  collapsed: 'ปาร์ตี้ล่ม',
  cancelled: 'ยกเลิก',
}

const STATUS_COLORS_B = {
  pending: '#f59e0b',
  confirmed: '#3b82f6',
  locked: '#22c55e',
  collapsed: '#ef4444',
  cancelled: '#64748b',
}

function BookingStatusBadge({ status }) {
  const color = STATUS_COLORS_B[status] || '#888' /* ds-allow-hardcode: status data-viz */
  return (
    <span style={{
      display: 'inline-flex', alignItems: 'center', gap: 5,
      padding: '3px 10px', borderRadius: 20,
      fontSize: 11, fontWeight: 700, letterSpacing: '0.04em',
      background: color + '1a', color, border: `1px solid ${color}55`,
      fontFamily: "'Sarabun', sans-serif", whiteSpace: 'nowrap',
    }}>
      <span style={{ width: 6, height: 6, borderRadius: '50%', background: color, flexShrink: 0 }} />
      {STATUS_LABELS_B[status] || status}
    </span>
  )
}

function ConfirmBookingModal({ booking, adminUser, onClose, showToast }) {
  const [room, setRoom] = useState(booking.room || '')
  const [adminNote, setAdminNote] = useState(booking.adminNote || '')
  const [saving, setSaving] = useState(false)

  const handleConfirm = async () => {
    if (!room) { showToast('กรุณาเลือกห้อง', 'error'); return }
    setSaving(true)
    try {
      const baseConfirmedAt = new Date().toISOString()
      const newDeadline = calculateDepositDeadline({
        ...booking,
        room,
        confirmedAt: baseConfirmedAt,
        members: booking.members || [],
      })
      await updateDoc(doc(db, 'bookings', booking.id), {
        status: 'confirmed',
        room,
        adminNote,
        depositDeadline: newDeadline,
        confirmedAt: baseConfirmedAt,
        confirmedBy: adminUser?.name || adminUser?.email || 'admin',
        updatedAt: serverTimestamp(),
      })
      showToast('ยืนยันการจองสำเร็จ')
      onClose()
    } catch (e) {
      showToast('เกิดข้อผิดพลาด: ' + e.message, 'error')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.72)', zIndex: 9900, display: 'flex', alignItems: 'flex-end', justifyContent: 'center' }}
      onClick={e => e.target === e.currentTarget && onClose()}>
      <div style={{
        background: 'var(--surface-elevated, #ffffff)', borderRadius: '20px 20px 0 0',
        width: '100%', maxWidth: 520,
        border: '1px solid var(--border-default)', borderBottom: 'none',
        boxShadow: '0 -8px 48px rgba(0,0,0,0.45)',
        fontFamily: "'Sarabun', sans-serif",
        animation: 'slideUp 0.28s cubic-bezier(0.22,1,0.36,1)',
      }}>
        {/* Handle bar */}
        <div style={{ display: 'flex', justifyContent: 'center', paddingTop: 14, paddingBottom: 4 }}>
          <div style={{ width: 40, height: 4, borderRadius: 2, background: 'var(--border-strong)' }} />
        </div>

        {/* Header */}
        <div style={{ padding: '12px 20px 0', display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 }}>
          <h3 style={{ margin: 0, fontSize: 17, fontWeight: 800, color: 'var(--text-primary)' }}>
            ยืนยันการจอง
          </h3>
          <button onClick={onClose} style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 17, color: 'var(--text-tertiary)', padding: 6, lineHeight: 1 }}>
            <i className="fas fa-times" />
          </button>
        </div>

        <div style={{ padding: '0 20px 28px', display: 'flex', flexDirection: 'column', gap: 16 }}>
          {/* Booking summary */}
          <div style={{ padding: '12px 14px', borderRadius: 10, background: 'var(--surface-page)', border: '1px solid var(--border-default)' }}>
            <div style={{ fontWeight: 800, fontSize: 14, color: 'var(--text-primary)', marginBottom: 3 }}>{booking.gameName || '-'}</div>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{booking.date}{booking.time ? ` · ${booking.time}` : ''} &middot; {booking.leaderName}</div>
          </div>

          {/* Room chip selector */}
          <div>
            <label style={{ display: 'block', fontSize: 11, fontWeight: 700, color: 'var(--text-tertiary)', marginBottom: 10, textTransform: 'uppercase', letterSpacing: '0.07em' }}>
              เลือกห้อง *
            </label>
            <div style={{ display: 'flex', gap: 7, flexWrap: 'wrap' }}>
              {ALL_ROOMS_ADMIN.map(r => {
                const rc = ROOM_COLORS_ADM[r] || '#888' /* ds-allow-hardcode: room data-viz */
                const sel = room === r
                return (
                  <button key={r} onClick={() => setRoom(r)}
                    style={{
                      display: 'inline-flex', alignItems: 'center', gap: 6,
                      padding: '6px 12px', borderRadius: 20, fontSize: 12, fontWeight: 700,
                      border: sel ? `1.5px solid ${rc}` : '1px solid var(--border-default)',
                      background: sel ? rc + '22' : 'var(--surface-page)',
                      color: sel ? rc : 'var(--text-secondary)',
                      cursor: 'pointer', transition: 'all 0.14s', fontFamily: "'Sarabun',sans-serif",
                    }}>
                    <span style={{ width: 7, height: 7, borderRadius: '50%', background: rc, flexShrink: 0 }} />
                    {r}
                  </button>
                )
              })}
            </div>
          </div>

          {/* Admin note */}
          <div>
            <label style={{ display: 'block', fontSize: 11, fontWeight: 700, color: 'var(--text-tertiary)', marginBottom: 6, textTransform: 'uppercase', letterSpacing: '0.07em' }}>
              หมายเหตุถึงสมาชิก
            </label>
            <textarea value={adminNote} onChange={e => setAdminNote(e.target.value)} rows={3}
              placeholder="เช่น นัดเวลา 18:00 น."
              style={{ width: '100%', padding: '10px 12px', borderRadius: 10, border: '1px solid var(--border-default)', background: 'var(--surface-page)', color: 'var(--text-primary)', fontSize: 13, fontFamily: "'Sarabun',sans-serif", outline: 'none', resize: 'vertical', boxSizing: 'border-box' }} />
          </div>

          {/* Actions */}
          <div style={{ display: 'flex', gap: 10 }}>
            <button onClick={onClose}
              style={{ flex: 1, padding: '13px', borderRadius: 10, border: '1px solid var(--border-default)', background: 'none', color: 'var(--text-secondary)', cursor: 'pointer', fontSize: 13, fontWeight: 700, fontFamily: "'Sarabun',sans-serif" }}>
              ยกเลิก
            </button>
            <button onClick={handleConfirm} disabled={saving || !room}
              style={{ flex: 2, padding: '13px', borderRadius: 10, border: 'none', background: room ? '#3b82f6' : 'var(--border-default)', color: room ? '#fff' : 'var(--text-tertiary)', cursor: saving || !room ? 'default' : 'pointer', fontSize: 14, fontWeight: 800, fontFamily: "'Sarabun',sans-serif", display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, transition: 'background 0.15s' }}> {/* ds-allow-hardcode: action blue */}
              {saving
                ? <><div style={{ width: 14, height: 14, border: '2px solid rgba(255,255,255,0.3)', borderTopColor: '#fff', borderRadius: '50%', animation: 'spin 0.8s linear infinite' }} /> กำลังบันทึก...</>
                : <><i className="fas fa-check" /> ยืนยันการจอง</>}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

function MockBookingModal({ adminUser, onClose, showToast, allGames = [], initialRoom = '', initialDate = '', initialTime = '13:00' }) {
  const today = new Date().toISOString().slice(0, 10)
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10)
  const dayAfter = new Date(Date.now() + 172800000).toISOString().slice(0, 10)

  const [date, setDate] = useState(initialDate || today)
  const [time, setTime] = useState(initialTime || '13:00')
  const [room, setRoom] = useState(initialRoom || '')
  const [note, setNote] = useState('')
  const [gameMode, setGameMode] = useState('select') // 'select' | 'custom'
  const [selectedGameId, setSelectedGameId] = useState('')
  const [customGameName, setCustomGameName] = useState('')
  const [gameSearch, setGameSearch] = useState('')
  const [saving, setSaving] = useState(false)

  const selectedGame = allGames.find(g => g.id === selectedGameId)

  const filteredGames = useMemo(() => {
    if (!gameSearch.trim()) return allGames
    const q = gameSearch.toLowerCase()
    return allGames.filter(g => (g.title || g.name || '').toLowerCase().includes(q))
  }, [allGames, gameSearch])

  const QUICK_TIMES = ['13:00', '14:00', '15:30', '18:00', '19:30', '21:00']
  const QUICK_PRESETS = [
    'ปิดห้องส่วนตัว (Private)',
    'งานวันเกิด / ปาร์ตี้',
    'ปิดซ่อมบำรุงห้อง',
    'Walk-in หน้าร้าน',
    'ถ่ายทำ / กองถ่าย',
  ]

  const handleSubmit = async () => {
    if (!date) { showToast('กรุณาเลือกวันที่', 'error'); return }
    if (!room) { showToast('กรุณาเลือกห้องที่ต้องการบล็อก', 'error'); return }

    const finalGameName = (gameMode === 'select' ? selectedGame?.title : customGameName) || customGameName || note || 'ปิดรอบส่วนตัว'
    const finalGameImage = (gameMode === 'select' ? (selectedGame?.image || selectedGame?.coverUrl) : '') || ''
    const finalGameId = (gameMode === 'select' ? selectedGameId : '') || ''

    setSaving(true)
    try {
      await addDoc(collection(db, 'bookings'), {
        gameId: finalGameId,
        gameName: finalGameName,
        gameImage: finalGameImage,
        date,
        time: time || '13:00',
        room,
        status: 'locked', // ล็อกห้องทันที
        isMock: true,
        mockNote: note || '',
        adminNote: note || '',
        leaderId: adminUser?.uid || 'admin',
        leaderName: adminUser?.name || 'Admin Block',
        leaderAvatar: '',
        members: [],
        maxMembers: selectedGame ? parseGamePlayerCount(selectedGame) : 0,
        depositAmount: 0,
        depositDeadline: '',
        confirmedAt: new Date().toISOString(),
        confirmedBy: adminUser?.name || 'admin',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      })
      showToast(`สร้าง Mock Block "${finalGameName}" (สถานะยืนยันแล้ว) สำเร็จ`, 'success')
      onClose()
    } catch (e) {
      showToast('เกิดข้อผิดพลาด: ' + e.message, 'error')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      style={{
        position: 'fixed', inset: 0,
        background: 'rgba(0,0,0,0.78)', backdropFilter: 'blur(5px)',
        zIndex: 9900, display: 'flex', alignItems: 'center', justifyContent: 'center',
        padding: '16px',
      }}
      onClick={e => e.target === e.currentTarget && onClose()}
    >
      <div
        style={{
          background: '#ffffff',
          borderRadius: 18, width: '100%', maxWidth: 580, maxHeight: '92vh',
          display: 'flex', flexDirection: 'column',
          border: '1px solid #e2e8f0',
          boxShadow: '0 24px 64px rgba(0,0,0,0.22)',
          fontFamily: "'Sarabun', sans-serif",
          overflow: 'hidden',
          animation: 'mmFadeUp 0.22s cubic-bezier(0.22,1,0.36,1)',
        }}
      >
        {/* Header */}
        <div style={{
          padding: '18px 22px', borderBottom: '1px solid #f1f5f9',
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          background: '#ffffff',
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div style={{
              width: 40, height: 40, borderRadius: 10,
              background: '#fef3c7', color: '#d97706',
              border: '1px solid #fde68a',
              display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 17,
            }}>
              <i className="fas fa-lock" />
            </div>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <h3 style={{ margin: 0, fontSize: 17, fontWeight: 800, color: '#0f172a' }}>
                  สร้าง Mock Block (ล็อกห้อง / จองพิเศษ)
                </h3>
              </div>
              <div style={{ fontSize: 12, color: '#64748b', marginTop: 2 }}>
                ระบบจะตั้งสถานะเป็น <strong style={{ color: '#059669' }}>"ยืนยันแล้ว"</strong> ทันที เพื่อล็อกห้องไม่ให้ลูกค้าจองชน
              </div>
            </div>
          </div>
          <button
            onClick={onClose}
            style={{
              background: 'none', border: 'none', cursor: 'pointer',
              fontSize: 16, color: '#94a3b8', padding: '6px 8px', borderRadius: 8,
              transition: 'background 0.15s, color 0.15s',
            }}
            onMouseEnter={e => { e.currentTarget.style.background = '#f1f5f9'; e.currentTarget.style.color = '#0f172a' }}
            onMouseLeave={e => { e.currentTarget.style.background = 'none'; e.currentTarget.style.color = '#94a3b8' }}
          >
            <i className="fas fa-times" />
          </button>
        </div>

        {/* Scrollable Form Body */}
        <div style={{ padding: '20px 22px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 16 }}>
          
          {/* Status Alert Badge */}
          <div style={{
            padding: '10px 14px', borderRadius: 10,
            background: '#ecfdf5', border: '1px solid #a7f3d0',
            display: 'flex', alignItems: 'center', gap: 10,
          }}>
            <i className="fas fa-check-circle" style={{ color: '#059669', fontSize: 16, flexShrink: 0 }} />
            <div style={{ fontSize: 12, color: '#065f46', lineHeight: 1.5 }}>
              <span style={{ color: '#047857', fontWeight: 800, marginRight: 6 }}>[สถานะ: ยืนยันแล้ว]</span>
              หลังบันทึก ระบบจะลงตารางและขึ้นในปฏิทินทันที พร้อมล็อกห้องอัตโนมัติ
            </div>
          </div>

          {/* Row 1: Date & Time */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 14 }}>
            {/* Date */}
            <div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                <label style={{ fontSize: 11, fontWeight: 700, color: '#475569', textTransform: 'uppercase', letterSpacing: '0.07em' }}>
                  วันที่เล่น / บล็อก *
                </label>
              </div>
              <input
                type="date"
                value={date}
                onChange={e => setDate(e.target.value)}
                style={{
                  width: '100%', padding: '9px 12px', borderRadius: 10,
                  border: '1px solid #cbd5e1', background: '#f8fafc',
                  color: '#0f172a', fontSize: 13.5, fontFamily: "'Sarabun',sans-serif",
                  outline: 'none', boxSizing: 'border-box',
                }}
              />
              {/* Quick Date Chips */}
              <div style={{ display: 'flex', gap: 5, marginTop: 6 }}>
                {[
                  { label: 'วันนี้', val: today },
                  { label: 'พรุ่งนี้', val: tomorrow },
                  { label: 'มะรืนนี้', val: dayAfter },
                ].map(item => (
                  <button
                    key={item.label}
                    type="button"
                    onClick={() => setDate(item.val)}
                    style={{
                      padding: '2px 8px', borderRadius: 6, fontSize: 10.5, fontWeight: 700,
                      border: date === item.val ? '1px solid var(--crimson-500)' : '1px solid #e2e8f0',
                      background: date === item.val ? 'rgba(198,36,25,0.08)' : '#f8fafc',
                      color: date === item.val ? 'var(--crimson-500)' : '#64748b',
                      cursor: 'pointer', fontFamily: "'Sarabun',sans-serif",
                    }}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Time */}
            <div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                <label style={{ fontSize: 11, fontWeight: 700, color: '#475569', textTransform: 'uppercase', letterSpacing: '0.07em' }}>
                  เวลาเริ่มรอบ *
                </label>
              </div>
              <input
                type="time"
                value={time}
                onChange={e => setTime(e.target.value)}
                style={{
                  width: '100%', padding: '9px 12px', borderRadius: 10,
                  border: '1px solid #cbd5e1', background: '#f8fafc',
                  color: '#0f172a', fontSize: 13.5, fontFamily: "'Sarabun',sans-serif",
                  outline: 'none', boxSizing: 'border-box',
                }}
              />
              {/* Quick Time Chips */}
              <div style={{ display: 'flex', gap: 4, marginTop: 6, flexWrap: 'wrap' }}>
                {QUICK_TIMES.map(t => (
                  <button
                    key={t}
                    type="button"
                    onClick={() => setTime(t)}
                    style={{
                      padding: '2px 7px', borderRadius: 6, fontSize: 10.5, fontWeight: 700,
                      border: time === t ? '1px solid #2563eb' : '1px solid #e2e8f0',
                      background: time === t ? 'rgba(37,99,235,0.08)' : '#f8fafc',
                      color: time === t ? '#2563eb' : '#64748b',
                      cursor: 'pointer', fontFamily: "'Sarabun',sans-serif",
                    }}
                  >
                    {t}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Row 2: Game / Event Name */}
          <div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8, flexWrap: 'wrap', gap: 6 }}>
              <label style={{ fontSize: 11, fontWeight: 700, color: '#475569', textTransform: 'uppercase', letterSpacing: '0.07em' }}>
                ชื่อเกม / รายละเอียดการบล็อก
              </label>
              {/* Mode Toggle */}
              <div style={{ display: 'flex', gap: 4, background: '#f1f5f9', padding: 2, borderRadius: 8, border: '1px solid #e2e8f0' }}>
                <button
                  type="button"
                  onClick={() => setGameMode('select')}
                  style={{
                    padding: '3px 9px', borderRadius: 6, fontSize: 11, fontWeight: 700,
                    border: 'none', cursor: 'pointer', fontFamily: "'Sarabun',sans-serif",
                    background: gameMode === 'select' ? 'var(--crimson-500)' : 'transparent',
                    color: gameMode === 'select' ? '#fff' : '#64748b',
                  }}
                >
                  <i className="fas fa-dice" style={{ marginRight: 4 }} /> เลือกเกมในร้าน ({allGames.length})
                </button>
                <button
                  type="button"
                  onClick={() => setGameMode('custom')}
                  style={{
                    padding: '3px 9px', borderRadius: 6, fontSize: 11, fontWeight: 700,
                    border: 'none', cursor: 'pointer', fontFamily: "'Sarabun',sans-serif",
                    background: gameMode === 'custom' ? 'var(--crimson-500)' : 'transparent',
                    color: gameMode === 'custom' ? '#fff' : '#64748b',
                  }}
                >
                  <i className="fas fa-pen" style={{ marginRight: 4 }} /> ระบุชื่อเอง / งานส่วนตัว
                </button>
              </div>
            </div>

            {gameMode === 'select' ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {allGames.length > 8 && (
                  <input
                    type="text"
                    placeholder="พิมพ์ค้นหาชื่อเกมในคลัง..."
                    value={gameSearch}
                    onChange={e => setGameSearch(e.target.value)}
                    style={{
                      width: '100%', padding: '7px 12px', borderRadius: 8,
                      border: '1px solid #cbd5e1', background: '#f8fafc',
                      color: '#0f172a', fontSize: 12.5, fontFamily: "'Sarabun',sans-serif",
                      outline: 'none', boxSizing: 'border-box',
                    }}
                  />
                )}
                <select
                  value={selectedGameId}
                  onChange={e => setSelectedGameId(e.target.value)}
                  style={{
                    width: '100%', padding: '9px 12px', borderRadius: 10,
                    border: '1px solid #cbd5e1', background: '#f8fafc',
                    color: '#0f172a', fontSize: 13.5, fontFamily: "'Sarabun',sans-serif",
                    outline: 'none', boxSizing: 'border-box', cursor: 'pointer',
                  }}
                >
                  <option value="">-- เลือกเกมจากคลัง --</option>
                  {filteredGames.map(g => (
                    <option key={g.id} value={g.id}>
                      {g.title || g.name} {g.players ? `(${g.players} คน)` : ''}
                    </option>
                  ))}
                </select>

                {/* Selected Game Preview */}
                {selectedGame && (
                  <div style={{
                    display: 'flex', alignItems: 'center', gap: 12, padding: '8px 12px',
                    borderRadius: 8, background: '#f8fafc', border: '1px solid #e2e8f0',
                  }}>
                    {(selectedGame.image || selectedGame.coverUrl) && (
                      <img
                        src={selectedGame.image || selectedGame.coverUrl}
                        alt=""
                        style={{ width: 36, height: 48, objectFit: 'cover', borderRadius: 4 }}
                      />
                    )}
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontSize: 13, fontWeight: 800, color: '#0f172a', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {selectedGame.title}
                      </div>
                      <div style={{ fontSize: 11, color: '#64748b', marginTop: 2 }}>
                        {selectedGame.players ? `${selectedGame.players} คน` : ''} · {selectedGame.difficulty || 'ปกติ'} · ฿{selectedGame.price || selectedGame.fullPrice || 0}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <input
                  type="text"
                  placeholder="เช่น งานส่วนตัว, ปิดห้องจัดเลี้ยง, Walk-in หน้าร้าน..."
                  value={customGameName}
                  onChange={e => setCustomGameName(e.target.value)}
                  style={{
                    width: '100%', padding: '9px 12px', borderRadius: 10,
                    border: '1px solid #cbd5e1', background: '#f8fafc',
                    color: '#0f172a', fontSize: 13.5, fontFamily: "'Sarabun',sans-serif",
                    outline: 'none', boxSizing: 'border-box',
                  }}
                />
                {/* Quick preset chips */}
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {QUICK_PRESETS.map(preset => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setCustomGameName(preset)}
                      style={{
                        padding: '4px 9px', borderRadius: 6, fontSize: 11, fontWeight: 700,
                        border: '1px solid #e2e8f0', background: '#f8fafc',
                        color: '#475569', cursor: 'pointer', fontFamily: "'Sarabun',sans-serif",
                      }}
                    >
                      {preset}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Row 3: Room Selection */}
          <div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
              <label style={{ fontSize: 11, fontWeight: 700, color: '#475569', textTransform: 'uppercase', letterSpacing: '0.07em' }}>
                ห้องที่ต้องการบล็อก *
              </label>
              {room && (
                <span style={{ fontSize: 11, fontWeight: 800, color: ROOM_COLORS_ADM[room] || 'var(--crimson-500)' }}>
                  เลือก: {room}
                </span>
              )}
            </div>

            {/* Room Grid */}
            <div style={{
              display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(120px, 1fr))',
              gap: 8, maxHeight: 180, overflowY: 'auto', padding: '2px',
            }}>
              {ALL_ROOMS_ADMIN.map(r => {
                const rc = ROOM_COLORS_ADM[r] || '#888'
                const sel = room === r
                return (
                  <button
                    key={r}
                    type="button"
                    onClick={() => setRoom(r)}
                    style={{
                      display: 'flex', alignItems: 'center', gap: 8,
                      padding: '8px 10px', borderRadius: 10, fontSize: 12, fontWeight: 700,
                      border: sel ? `1.5px solid ${rc}` : '1px solid #e2e8f0',
                      background: sel ? rc + '18' : '#f8fafc',
                      color: sel ? rc : '#1e293b',
                      cursor: 'pointer', transition: 'all 0.12s', fontFamily: "'Sarabun',sans-serif",
                      textAlign: 'left',
                    }}
                  >
                    <span style={{ width: 8, height: 8, borderRadius: '50%', background: rc, flexShrink: 0 }} />
                    <span style={{ flex: 1, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {r}
                    </span>
                    {sel && <i className="fas fa-check" style={{ fontSize: 10, color: rc }} />}
                  </button>
                )
              })}
            </div>
          </div>

          {/* Row 4: Note */}
          <div>
            <label style={{ display: 'block', fontSize: 11, fontWeight: 700, color: '#475569', marginBottom: 6, textTransform: 'uppercase', letterSpacing: '0.07em' }}>
              หมายเหตุเพิ่มเติม (Admin Note)
            </label>
            <textarea
              rows={2}
              placeholder="เช่น ผู้ติดต่อ, เบอร์โทร, เหตุผลการบล็อกห้อง หรือข้อความถึงทีมงาน..."
              value={note}
              onChange={e => setNote(e.target.value)}
              style={{
                width: '100%', padding: '9px 12px', borderRadius: 10,
                border: '1px solid #cbd5e1', background: '#f8fafc',
                color: '#0f172a', fontSize: 13, fontFamily: "'Sarabun',sans-serif",
                outline: 'none', resize: 'vertical', boxSizing: 'border-box',
              }}
            />
          </div>

        </div>

        {/* Modal Actions */}
        <div style={{
          padding: '16px 22px', borderTop: '1px solid #f1f5f9',
          display: 'flex', alignItems: 'center', gap: 10, background: '#ffffff',
        }}>
          <button
            type="button"
            onClick={onClose}
            style={{
              flex: 1, padding: '12px', borderRadius: 10,
              border: '1px solid #cbd5e1', background: '#ffffff',
              color: '#475569', cursor: 'pointer',
              fontSize: 13, fontWeight: 700, fontFamily: "'Sarabun',sans-serif",
            }}
          >
            ยกเลิก
          </button>
          <button
            type="button"
            onClick={handleSubmit}
            disabled={saving || !date || !room}
            style={{
              flex: 2, padding: '12px', borderRadius: 10, border: 'none',
              background: date && room ? 'var(--crimson-500)' : '#e2e8f0',
              color: date && room ? '#fff' : '#94a3b8',
              cursor: saving || !date || !room ? 'default' : 'pointer',
              fontSize: 13.5, fontWeight: 800, fontFamily: "'Sarabun',sans-serif",
              display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
              transition: 'all 0.15s',
              boxShadow: date && room ? '0 4px 16px rgba(198,36,25,0.25)' : 'none',
            }}
          >
            {saving ? (
              <>
                <div style={{ width: 14, height: 14, border: '2px solid rgba(255,255,255,0.3)', borderTopColor: '#fff', borderRadius: '50%', animation: 'spin 0.8s linear infinite' }} />
                กำลังบันทึก...
              </>
            ) : (
              <>
                <i className="fas fa-lock" /> ยืนยันและบล็อกห้อง (สถานะยืนยันแล้ว)
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  )
}

const BOOKING_ROOMS = [
  'Waiting Area 1', 'Waiting Area 2', '404 Bar', 'Japanese Room',
  'Chinese Room', 'Europe Room', 'Ghost Room', 'Projector Room',
  '5 Floor', 'Yang', 'Chinese DM', 'Thai DM',
]

const ROOM_COLORS_ADM = {
  'Waiting Area 1': '#94a3b8',
  'Waiting Area 2': '#64748b',
  '404 Bar': '#f59e0b',
  'Japanese Room': '#ef4444',
  'Chinese Room': '#f97316',
  'Europe Room': '#3b82f6',
  'Ghost Room': '#8b5cf6',
  'Projector Room': '#06b6d4',
  '5 Floor': '#22c55e',
  'Yang': '#ec4899',
  'Chinese DM': '#c62419',
  'Thai DM': '#d97706',
}

const THAI_MONTHS_SHORT = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.']
const THAI_DAYS_SHORT = ['อา', 'จ', 'อ', 'พ', 'พฤ', 'ศ', 'ส']

function formatThaiDateDisplay(dateStr) {
  if (!dateStr) return '-'
  try {
    const parts = dateStr.split('-')
    if (parts.length < 3) return dateStr
    const y = parseInt(parts[0], 10)
    const m = parseInt(parts[1], 10)
    const d = parseInt(parts[2], 10)
    const dt = new Date(y, m - 1, d)
    const dayName = THAI_DAYS_SHORT[dt.getDay()] || ''
    const monthName = THAI_MONTHS_SHORT[m - 1] || ''
    return `${dayName} ${d} ${monthName}`
  } catch {
    return dateStr
  }
}

// ── Room Schedule Matrix & Timeline Controller ──────────────────────────────
function RoomScheduleMatrix({ bookings = [], allGames = [], onSelectBooking, onQuickBook }) {
  const [dayOffset, setDayOffset] = useState(0)
  const [viewMode, setViewMode] = useState('matrix') // 'matrix' | 'timeline'
  const [selectedDayForTimeline, setSelectedDayForTimeline] = useState(() => {
    return new Date().toISOString().slice(0, 10)
  })

  const today = useMemo(() => new Date(), [])
  const todayStr = useMemo(() => today.toISOString().slice(0, 10), [today])

  // Compute 14 consecutive days based on dayOffset
  const days = useMemo(() => {
    return Array.from({ length: 14 }, (_, i) => {
      const d = new Date(today)
      d.setDate(today.getDate() + dayOffset + i)
      return d.toISOString().slice(0, 10)
    })
  }, [today, dayOffset])

  // Multi-booking occupant map: date -> room -> array of bookings
  const occupiedMap = useMemo(() => {
    const map = {}
    bookings.forEach(b => {
      if (b.status === 'cancelled') return
      if (b.room && b.date) {
        if (!map[b.date]) map[b.date] = {}
        if (!map[b.date][b.room]) map[b.date][b.room] = []
        map[b.date][b.room].push(b)
      }
    })
    // Sort slots by time
    Object.keys(map).forEach(d => {
      Object.keys(map[d]).forEach(r => {
        map[d][r].sort((a, b) => (a.time || '').localeCompare(b.time || ''))
      })
    })
    return map
  }, [bookings])

  return (
    <div style={{
      marginBottom: 32,
      background: 'var(--surface-card)',
      borderRadius: 16,
      border: '1px solid var(--border-default)',
      boxShadow: '0 4px 24px rgba(0, 0, 0, 0.05)',
      overflow: 'hidden',
    }}>
      {/* ── Control & Filter Header ── */}
      <div style={{
        padding: '16px 20px',
        borderBottom: '1px solid var(--border-default)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        flexWrap: 'wrap',
        gap: 14,
        background: 'var(--surface-elevated)',
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <div style={{
            width: 36,
            height: 36,
            borderRadius: 10,
            background: 'rgba(229, 9, 20, 0.1)',
            color: 'var(--crimson-500)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: 16,
          }}>
            <i className="fas fa-th-large" />
          </div>
          <div>
            <div style={{ fontSize: 15, fontWeight: 800, color: 'var(--text-primary)', letterSpacing: '-0.01em' }}>
              ผังห้องและตารางรอบเกม (ROOM MATRIX & TIMELINE)
            </div>
            <div style={{ fontSize: 11, color: 'var(--text-tertiary)', marginTop: 2 }}>
              คลิกที่รอบเวลาเพื่อจัดการปาร์ตี้ หรือคลิกช่องว่างเพื่อบล็อกห้องทันที
            </div>
          </div>
        </div>

        {/* View Toggle & Day Navigation */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          {/* View Mode Buttons */}
          <div style={{
            display: 'flex',
            background: 'var(--surface-page)',
            padding: 3,
            borderRadius: 10,
            border: '1px solid var(--border-default)',
          }}>
            <button
              type="button"
              onClick={() => setViewMode('matrix')}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                padding: '6px 12px',
                borderRadius: 8,
                border: 'none',
                background: viewMode === 'matrix' ? 'var(--surface-card)' : 'transparent',
                color: viewMode === 'matrix' ? 'var(--crimson-500)' : 'var(--text-secondary)',
                fontWeight: viewMode === 'matrix' ? 800 : 600,
                fontSize: 12,
                cursor: 'pointer',
                boxShadow: viewMode === 'matrix' ? '0 2px 6px rgba(0,0,0,0.08)' : 'none',
                transition: 'all 0.15s',
              }}
            >
              <i className="fas fa-calendar-alt" />
              <span>ผัง 14 วัน</span>
            </button>
            <button
              type="button"
              onClick={() => setViewMode('timeline')}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                padding: '6px 12px',
                borderRadius: 8,
                border: 'none',
                background: viewMode === 'timeline' ? 'var(--surface-card)' : 'transparent',
                color: viewMode === 'timeline' ? 'var(--crimson-500)' : 'var(--text-secondary)',
                fontWeight: viewMode === 'timeline' ? 800 : 600,
                fontSize: 12,
                cursor: 'pointer',
                boxShadow: viewMode === 'timeline' ? '0 2px 6px rgba(0,0,0,0.08)' : 'none',
                transition: 'all 0.15s',
              }}
            >
              <i className="fas fa-stream" />
              <span>คิวห้องรายวัน</span>
            </button>
          </div>

          {/* Date Pagination (Only in Matrix View) */}
          {viewMode === 'matrix' && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              <button
                type="button"
                onClick={() => setDayOffset(prev => prev - 7)}
                title="7 วันก่อนหน้า"
                style={{
                  padding: '7px 10px',
                  borderRadius: 8,
                  border: '1px solid var(--border-default)',
                  background: 'var(--surface-page)',
                  color: 'var(--text-secondary)',
                  cursor: 'pointer',
                  fontSize: 12,
                }}
              >
                <i className="fas fa-chevron-left" />
              </button>
              <button
                type="button"
                onClick={() => setDayOffset(0)}
                style={{
                  padding: '7px 12px',
                  borderRadius: 8,
                  border: '1px solid var(--border-default)',
                  background: dayOffset === 0 ? 'rgba(229, 9, 20, 0.08)' : 'var(--surface-page)',
                  color: dayOffset === 0 ? 'var(--crimson-500)' : 'var(--text-secondary)',
                  fontWeight: 800,
                  cursor: 'pointer',
                  fontSize: 11.5,
                }}
              >
                วันนี้
              </button>
              <button
                type="button"
                onClick={() => setDayOffset(prev => prev + 7)}
                title="7 วันถัดไป"
                style={{
                  padding: '7px 10px',
                  borderRadius: 8,
                  border: '1px solid var(--border-default)',
                  background: 'var(--surface-page)',
                  color: 'var(--text-secondary)',
                  cursor: 'pointer',
                  fontSize: 12,
                }}
              >
                <i className="fas fa-chevron-right" />
              </button>
            </div>
          )}
        </div>
      </div>

      {/* ── MODE 1: MATRIX VIEW (FULL WIDTH RESPONSIVE) ── */}
      {viewMode === 'matrix' && (
        <div style={{ position: 'relative' }}>
          <div style={{ overflowX: 'auto', WebkitOverflowScrolling: 'touch', padding: '16px 20px' }}>
            <div style={{ minWidth: 1050 }}>
              {/* Day Header Row */}
              <div style={{
                display: 'grid',
                gridTemplateColumns: '130px repeat(14, minmax(64px, 1fr))',
                gap: 4,
                marginBottom: 8,
              }}>
                <div style={{
                  fontSize: 11,
                  fontWeight: 800,
                  color: 'var(--text-tertiary)',
                  textTransform: 'uppercase',
                  letterSpacing: '0.08em',
                  display: 'flex',
                  alignItems: 'center',
                }}>
                  ห้อง / วันที่
                </div>
                {days.map(d => {
                  const dt = new Date(d + 'T00:00:00')
                  const isToday = d === todayStr
                  const dayName = THAI_DAYS_SHORT[dt.getDay()]
                  const monthName = THAI_MONTHS_SHORT[dt.getMonth()]
                  return (
                    <div
                      key={d}
                      style={{
                        textAlign: 'center',
                        padding: '6px 2px',
                        borderRadius: 10,
                        background: isToday ? 'rgba(229, 9, 20, 0.1)' : 'var(--surface-page)',
                        border: isToday ? '1.5px solid var(--crimson-500)' : '1px solid var(--border-default)',
                        boxShadow: isToday ? '0 2px 8px rgba(229, 9, 20, 0.15)' : 'none',
                      }}
                    >
                      <div style={{
                        fontSize: 10,
                        fontWeight: 800,
                        color: isToday ? 'var(--crimson-500)' : 'var(--text-tertiary)',
                        lineHeight: 1.2,
                      }}>
                        {dayName}
                      </div>
                      <div style={{
                        fontSize: 13,
                        fontWeight: 900,
                        color: isToday ? 'var(--crimson-500)' : 'var(--text-primary)',
                        lineHeight: 1.2,
                        marginTop: 2,
                      }}>
                        {dt.getDate()}
                      </div>
                      <div style={{
                        fontSize: 9,
                        color: isToday ? 'var(--crimson-500)' : 'var(--text-tertiary)',
                        lineHeight: 1,
                        marginTop: 1,
                        opacity: 0.8,
                      }}>
                        {monthName}
                      </div>
                    </div>
                  )
                })}
              </div>

              {/* Room Rows */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                {BOOKING_ROOMS.map(room => {
                  const roomColor = ROOM_COLORS_ADM[room] || '#888'
                  return (
                    <div
                      key={room}
                      style={{
                        display: 'grid',
                        gridTemplateColumns: '130px repeat(14, minmax(64px, 1fr))',
                        gap: 4,
                        alignItems: 'stretch',
                      }}
                    >
                      {/* Room Label */}
                      <div style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        padding: '6px 10px',
                        background: 'var(--surface-page)',
                        borderRadius: 8,
                        border: '1px solid var(--border-default)',
                        minWidth: 0,
                      }}>
                        <span style={{
                          width: 8,
                          height: 8,
                          borderRadius: '50%',
                          background: roomColor,
                          flexShrink: 0,
                          boxShadow: `0 0 6px ${roomColor}66`,
                        }} />
                        <span style={{
                          fontSize: 11.5,
                          fontWeight: 700,
                          color: 'var(--text-primary)',
                          whiteSpace: 'nowrap',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                        }}>
                          {room}
                        </span>
                      </div>

                      {/* Day Cells */}
                      {days.map(d => {
                        const slots = occupiedMap[d]?.[room] || []
                        const isToday = d === todayStr
                        const hasSlots = slots.length > 0

                        return (
                          <div
                            key={d}
                            style={{
                              minHeight: 38,
                              borderRadius: 8,
                              padding: 3,
                              display: 'flex',
                              flexDirection: 'column',
                              gap: 3,
                              justifyContent: 'center',
                              background: hasSlots
                                ? 'rgba(0,0,0,0.02)'
                                : isToday
                                  ? 'rgba(229, 9, 20, 0.03)'
                                  : 'var(--surface-page)',
                              border: isToday
                                ? '1px dashed rgba(229, 9, 20, 0.4)'
                                : '1px solid var(--border-default)',
                              transition: 'all 0.15s ease',
                              position: 'relative',
                            }}
                          >
                            {hasSlots ? (
                              slots.map(b => {
                                const isMock = !!b.isMock
                                const col = isMock
                                  ? '#f59e0b'
                                  : STATUS_COLORS_B[b.status] || '#3b82f6'
                                const memberCount = b.members?.length || 0
                                const paidCount = b.members?.filter(m => m.paidDeposit).length || 0

                                return (
                                  <div
                                    key={b.id}
                                    onClick={() => onSelectBooking && onSelectBooking(b)}
                                    title={`${isMock ? `[Mock Block] ${b.gameName || 'บล็อกห้อง'}` : (b.gameName || '-')} (${b.time || '13:00'}) · ${STATUS_LABELS_B[b.status] || b.status} · ${b.leaderName || ''} (${paidCount}/${memberCount} จ่าย)`}
                                    style={{
                                      padding: '3px 5px',
                                      borderRadius: 6,
                                      background: col + '1f',
                                      border: `1px solid ${col}88`,
                                      cursor: 'pointer',
                                      display: 'flex',
                                      alignItems: 'center',
                                      justifyContent: 'space-between',
                                      gap: 3,
                                      boxShadow: '0 1px 4px rgba(0,0,0,0.05)',
                                      transition: 'transform 0.1s, box-shadow 0.1s',
                                    }}
                                    onMouseEnter={e => {
                                      e.currentTarget.style.transform = 'translateY(-1px)'
                                      e.currentTarget.style.boxShadow = `0 3px 8px ${col}44`
                                    }}
                                    onMouseLeave={e => {
                                      e.currentTarget.style.transform = 'translateY(0)'
                                      e.currentTarget.style.boxShadow = '0 1px 4px rgba(0,0,0,0.05)'
                                    }}
                                  >
                                    <div style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
                                      {isMock ? (
                                        <i className="fas fa-lock" style={{ fontSize: 9, color: col, flexShrink: 0 }} />
                                      ) : (
                                        <span style={{ width: 5, height: 5, borderRadius: '50%', background: col, flexShrink: 0 }} />
                                      )}
                                      <span style={{
                                        fontSize: 10,
                                        fontWeight: 800,
                                        color: col,
                                        fontFamily: "'Sarabun', sans-serif",
                                        letterSpacing: '-0.02em',
                                      }}>
                                        {b.time || '13:00'}
                                      </span>
                                    </div>
                                    {!isMock && memberCount > 0 && (
                                      <span style={{
                                        fontSize: 8.5,
                                        fontWeight: 800,
                                        padding: '1px 3px',
                                        borderRadius: 4,
                                        background: paidCount >= memberCount ? '#10b981' : 'rgba(0,0,0,0.08)',
                                        color: paidCount >= memberCount ? '#fff' : 'var(--text-tertiary)',
                                      }}>
                                        {paidCount}/{memberCount}
                                      </span>
                                    )}
                                  </div>
                                )
                              })
                            ) : (
                              <button
                                type="button"
                                onClick={() => onQuickBook && onQuickBook(room, d)}
                                title={`คลิกเพื่อบล็อกห้อง ${room} ในวันที่ ${d}`}
                                style={{
                                  width: '100%',
                                  height: '100%',
                                  minHeight: 32,
                                  border: 'none',
                                  background: 'transparent',
                                  cursor: 'pointer',
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  color: 'var(--text-tertiary)',
                                  opacity: 0.25,
                                  fontSize: 11,
                                  transition: 'all 0.15s',
                                  borderRadius: 6,
                                }}
                                onMouseEnter={e => {
                                  e.currentTarget.style.opacity = '1'
                                  e.currentTarget.style.color = 'var(--crimson-500)'
                                  e.currentTarget.style.background = 'rgba(229, 9, 20, 0.08)'
                                }}
                                onMouseLeave={e => {
                                  e.currentTarget.style.opacity = '0.25'
                                  e.currentTarget.style.color = 'var(--text-tertiary)'
                                  e.currentTarget.style.background = 'transparent'
                                }}
                              >
                                <i className="fas fa-plus" />
                              </button>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  )
                })}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── MODE 2: TIMELINE PLANNER VIEW (DAY-FOCUSED) ── */}
      {viewMode === 'timeline' && (
        <div style={{ padding: '20px' }}>
          {/* Day Selector Strip */}
          <div style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 12,
            marginBottom: 20,
            padding: '12px 16px',
            background: 'var(--surface-elevated)',
            borderRadius: 12,
            border: '1px solid var(--border-default)',
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--text-secondary)' }}>
                เลือกวันที่ต้องการดูผังห้อง:
              </span>
              <input
                type="date"
                value={selectedDayForTimeline}
                onChange={e => e.target.value && setSelectedDayForTimeline(e.target.value)}
                style={{
                  padding: '7px 12px',
                  borderRadius: 8,
                  border: '1px solid var(--border-default)',
                  background: 'var(--surface-page)',
                  color: 'var(--text-primary)',
                  fontSize: 13,
                  fontWeight: 700,
                  outline: 'none',
                  cursor: 'pointer',
                }}
              />
            </div>

            {/* Quick Date Pills */}
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {[
                { label: 'วันนี้', val: todayStr },
                { label: 'พรุ่งนี้', val: new Date(Date.now() + 86400000).toISOString().slice(0, 10) },
                { label: 'มะรืนนี้', val: new Date(Date.now() + 172800000).toISOString().slice(0, 10) },
              ].map(p => (
                <button
                  key={p.val}
                  type="button"
                  onClick={() => setSelectedDayForTimeline(p.val)}
                  style={{
                    padding: '6px 12px',
                    borderRadius: 20,
                    border: selectedDayForTimeline === p.val ? '1px solid var(--crimson-500)' : '1px solid var(--border-default)',
                    background: selectedDayForTimeline === p.val ? 'rgba(229, 9, 20, 0.1)' : 'var(--surface-page)',
                    color: selectedDayForTimeline === p.val ? 'var(--crimson-500)' : 'var(--text-secondary)',
                    fontWeight: selectedDayForTimeline === p.val ? 800 : 600,
                    fontSize: 12,
                    cursor: 'pointer',
                  }}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>

          {/* Rooms Grid for Selected Day */}
          <div style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fill, minmax(290px, 1fr))',
            gap: 16,
          }}>
            {BOOKING_ROOMS.map(room => {
              const roomColor = ROOM_COLORS_ADM[room] || '#888'
              const dayBookings = occupiedMap[selectedDayForTimeline]?.[room] || []

              return (
                <div
                  key={room}
                  style={{
                    borderRadius: 14,
                    background: 'var(--surface-page)',
                    border: '1px solid var(--border-default)',
                    overflow: 'hidden',
                    display: 'flex',
                    flexDirection: 'column',
                    boxShadow: '0 2px 10px rgba(0,0,0,0.03)',
                  }}
                >
                  {/* Room Card Header */}
                  <div style={{
                    padding: '12px 16px',
                    background: 'var(--surface-elevated)',
                    borderBottom: '1px solid var(--border-default)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                  }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span style={{ width: 10, height: 10, borderRadius: '50%', background: roomColor, boxShadow: `0 0 6px ${roomColor}88` }} />
                      <span style={{ fontSize: 13.5, fontWeight: 800, color: 'var(--text-primary)' }}>
                        {room}
                      </span>
                    </div>
                    <span style={{
                      fontSize: 11,
                      fontWeight: 700,
                      padding: '2px 8px',
                      borderRadius: 12,
                      background: dayBookings.length > 0 ? 'rgba(59, 130, 246, 0.12)' : 'rgba(0,0,0,0.05)',
                      color: dayBookings.length > 0 ? '#3b82f6' : 'var(--text-tertiary)',
                    }}>
                      {dayBookings.length > 0 ? `${dayBookings.length} รอบจอง` : 'ว่าง'}
                    </span>
                  </div>

                  {/* Room Bookings Body */}
                  <div style={{ padding: '12px', flex: 1, display: 'flex', flexDirection: 'column', gap: 10 }}>
                    {dayBookings.length > 0 ? (
                      dayBookings.map(b => {
                        const isMock = !!b.isMock
                        const matchedGame = allGames.find(g => g.id === b.gameId || (g.title || g.name) === b.gameName)
                        const coverImg = matchedGame?.image || b.gameImage || ''
                        const col = isMock ? '#f59e0b' : (STATUS_COLORS_B[b.status] || '#3b82f6')
                        const memberCount = b.members?.length || 0
                        const paidCount = b.members?.filter(m => m.paidDeposit).length || 0

                        return (
                          <div
                            key={b.id}
                            style={{
                              padding: '10px',
                              borderRadius: 10,
                              background: 'var(--surface-card)',
                              border: `1px solid ${col}44`,
                              display: 'flex',
                              gap: 10,
                              alignItems: 'center',
                            }}
                          >
                            {/* Mini Poster Thumbnail */}
                            <div style={{
                              width: 44,
                              height: 58,
                              borderRadius: 6,
                              overflow: 'hidden',
                              background: '#1a1a1a',
                              flexShrink: 0,
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                            }}>
                              {coverImg ? (
                                <img
                                  src={convertImg(coverImg, 100)}
                                  alt="cover"
                                  style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                                />
                              ) : (
                                <i className={isMock ? 'fas fa-lock' : 'fas fa-dice'} style={{ color: col, fontSize: 16 }} />
                              )}
                            </div>

                            {/* Info */}
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 2 }}>
                                <span style={{
                                  fontSize: 11,
                                  fontWeight: 800,
                                  padding: '1px 6px',
                                  borderRadius: 4,
                                  background: col + '22',
                                  color: col,
                                }}>
                                  {b.time || '13:00'}
                                </span>
                                <BookingStatusBadge status={b.status} />
                              </div>
                              <div style={{
                                fontSize: 13,
                                fontWeight: 800,
                                color: 'var(--text-primary)',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}>
                                {b.gameName || (isMock ? 'Mock Block' : '-')}
                              </div>
                              <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                                <i className="fas fa-user" style={{ fontSize: 9, marginRight: 4, opacity: 0.6 }} />
                                {b.leaderName || '-'} · จ่าย {paidCount}/{memberCount} คน
                              </div>
                            </div>

                            {/* Quick Manage Button */}
                            <button
                              type="button"
                              onClick={() => onSelectBooking && onSelectBooking(b)}
                              style={{
                                padding: '6px 10px',
                                borderRadius: 8,
                                border: 'none',
                                background: 'var(--crimson-500)',
                                color: '#fff',
                                fontWeight: 700,
                                fontSize: 11,
                                cursor: 'pointer',
                                flexShrink: 0,
                              }}
                            >
                              จัดการ
                            </button>
                          </div>
                        )
                      })
                    ) : (
                      <div style={{
                        padding: '24px 12px',
                        textAlign: 'center',
                        color: 'var(--text-tertiary)',
                        fontSize: 12,
                      }}>
                        <div style={{ marginBottom: 8, opacity: 0.4 }}>
                          <i className="fas fa-door-open" style={{ fontSize: 24 }} />
                        </div>
                        <div>ห้องว่างตลอดวัน</div>
                        <button
                          type="button"
                          onClick={() => onQuickBook && onQuickBook(room, selectedDayForTimeline)}
                          style={{
                            marginTop: 10,
                            padding: '6px 12px',
                            borderRadius: 8,
                            border: '1px solid var(--border-default)',
                            background: 'var(--surface-elevated)',
                            color: 'var(--text-secondary)',
                            fontWeight: 700,
                            fontSize: 11,
                            cursor: 'pointer',
                          }}
                        >
                          <i className="fas fa-lock" style={{ marginRight: 4 }} /> บล็อกห้องนี้
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* ── Status Legend Footer ── */}
      <div style={{
        padding: '10px 20px',
        borderTop: '1px solid var(--border-default)',
        background: 'var(--surface-elevated)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        flexWrap: 'wrap',
        gap: 10,
      }}>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
          <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-tertiary)', textTransform: 'uppercase' }}>
            สถานะรอบ:
          </span>
          {Object.entries(STATUS_LABELS_B).map(([k, v]) => (
            <span
              key={k}
              style={{
                fontSize: 11,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                color: 'var(--text-secondary)',
                background: 'var(--surface-page)',
                border: '1px solid var(--border-default)',
                borderRadius: 20,
                padding: '2px 9px',
              }}
            >
              <span style={{ width: 8, height: 8, borderRadius: '50%', background: STATUS_COLORS_B[k] || '#888' }} />
              {v}
            </span>
          ))}
          <span style={{
            fontSize: 11,
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            color: 'var(--text-secondary)',
            background: 'var(--surface-page)',
            border: '1px solid var(--border-default)',
            borderRadius: 20,
            padding: '2px 9px',
          }}>
            <i className="fas fa-lock" style={{ fontSize: 9, color: '#f59e0b' }} />
            Mock Block
          </span>
        </div>
      </div>
    </div>
  )
}

// ── Main Bookings Admin Controller Tab ───────────────────────────────────────
function BookingsTab({ showToast, adminUser, allGames = [] }) {
  const [bookings, setBookings] = useState([])
  const [loading, setLoading] = useState(true)
  const [statusFilter, setStatusFilter] = useState('all')
  const [dateFilter, setDateFilter] = useState('all') // 'all' | 'today' | 'upcoming' | 'past'
  const [searchQuery, setSearchQuery] = useState('')
  const [viewLayout, setViewLayout] = useState('cards') // 'cards' | 'table'

  const [confirmModal, setConfirmModal] = useState(null)
  const [editModal, setEditModal]       = useState(null)
  const [mockModal, setMockModal]       = useState(false)
  const [mockInitial, setMockInitial]   = useState({ room: '', date: '', time: '13:00' })

  const [bookingEnabled, setBookingEnabled] = useState(() => {
    try {
      const cached = localStorage.getItem('sofun_booking_enabled')
      if (cached !== null) return cached === 'true'
    } catch {}
    return false
  })
  const [settingUpdating, setSettingUpdating] = useState(false)

  // Listen to system setting
  useEffect(() => {
    const unsub = onSnapshot(doc(db, 'settings', 'booking'), snap => {
      if (snap.exists()) {
        const isEnabled = snap.data().enabled === true
        setBookingEnabled(isEnabled)
        try { localStorage.setItem('sofun_booking_enabled', String(isEnabled)) } catch {}
      } else {
        setBookingEnabled(false)
        try { localStorage.setItem('sofun_booking_enabled', 'false') } catch {}
      }
    }, err => {
      console.warn('Failed to listen to settings/booking:', err)
    })
    return unsub
  }, [])

  const handleToggleBookingSystem = async () => {
    if (settingUpdating) return
    const nextState = !bookingEnabled
    const confirmMsg = nextState
      ? 'ต้องการ "เปิด" ระบบจองและปาร์ตี้ใช่หรือไม่?\n(เมนู จอง และ ปาร์ตี้ ใน Navbar จะแสดงตามปกติ)'
      : 'ต้องการ "ปิด" ระบบจองและปาร์ตี้ใช่หรือไม่?\n(เมนู จอง และ ปาร์ตี้ ใน Navbar จะถูกซ่อน และปุ่มจองจะคัดลอกข้อมูลเกมพร้อมเปิด LINE @sofunclub แทน)'
    if (!window.confirm(confirmMsg)) return

    setSettingUpdating(true)
    try {
      await setDoc(doc(db, 'settings', 'booking'), {
        enabled: nextState,
        updatedAt: serverTimestamp(),
        updatedBy: adminUser?.email || adminUser?.displayName || 'admin',
      }, { merge: true })
      showToast(nextState ? 'เปิดระบบจองและปาร์ตี้เรียบร้อยแล้ว' : 'ปิดระบบจองเรียบร้อยแล้ว (เปลี่ยนเป็นส่งข้อมูลไป LINE)')
    } catch (e) {
      showToast('เกิดข้อผิดพลาดในการเปลี่ยนสถานะ: ' + e.message, 'error')
    } finally {
      setSettingUpdating(false)
    }
  }

  // Live snapshot of all bookings
  useEffect(() => {
    const q = query(collection(db, 'bookings'), orderBy('createdAt', 'desc'))
    const unsub = onSnapshot(q, snap => {
      setBookings(snap.docs.map(d => ({ id: d.id, ...d.data() })))
      setLoading(false)
    }, () => setLoading(false))
    return unsub
  }, [])

  const handleDelete = async (id) => {
    if (!window.confirm('ยืนยันลบการจองนี้อย่างถาวรหรือไม่? ข้อมูลปาร์ตี้และสลิปจะถูกลบออกจากระบบ')) return
    try {
      await deleteDoc(doc(db, 'bookings', id))
      showToast('ลบการจองเรียบร้อยแล้ว')
    } catch (e) {
      showToast('เกิดข้อผิดพลาดในการลบ: ' + e.message, 'error')
    }
  }

  const handleVerifySlip = async (bookingId, memberUid) => {
    try {
      const ref = doc(db, 'bookings', bookingId)
      const snap = await getDoc(ref)
      if (!snap.exists()) { showToast('ไม่พบการจอง', 'error'); return }
      const data = snap.data()
      const updatedMembers = (data.members || []).map(m =>
        m.uid === memberUid
          ? { ...m, paidDeposit: true, paidAt: new Date().toISOString(), slipStatus: 'verified' }
          : m
      )
      const paidCount = updatedMembers.filter(m => m.paidDeposit).length
      const maxMembers = data.maxMembers || 6
      const isFullAndPaid = paidCount >= maxMembers
      const newDeadline = calculateDepositDeadline({
        ...data,
        members: updatedMembers,
      })
      const payload = {
        members: updatedMembers,
        depositDeadline: newDeadline,
        updatedAt: serverTimestamp(),
      }
      if (isFullAndPaid && data.status === 'confirmed') payload.status = 'locked'
      await updateDoc(ref, payload)
      showToast(isFullAndPaid ? 'ครบแล้ว  -  ระบบล็อกห้องอัตโนมัติ' : 'ยืนยันสลิปสำเร็จ')
    } catch (e) { showToast('เกิดข้อผิดพลาด: ' + e.message, 'error') }
  }

  const handleRejectSlip = async (bookingId, memberUid) => {
    if (!window.confirm('ปฏิเสธสลิปนี้ใช่ไหม? สมาชิกจะต้องอัปโหลดสลิปใหม่')) return
    try {
      const ref = doc(db, 'bookings', bookingId)
      const snap = await getDoc(ref)
      if (!snap.exists()) { showToast('ไม่พบการจอง', 'error'); return }
      const updatedMembers = (snap.data().members || []).map(m =>
        m.uid === memberUid ? { ...m, slipStatus: 'rejected', slipUrl: '' } : m
      )
      await updateDoc(ref, { members: updatedMembers, updatedAt: serverTimestamp() })
      showToast('ปฏิเสธสลิปแล้ว')
    } catch (e) { showToast('เกิดข้อผิดพลาด: ' + e.message, 'error') }
  }

  // Today reference
  const todayStr = useMemo(() => new Date().toISOString().slice(0, 10), [])

  // KPI Calculations
  const kpis = useMemo(() => {
    const todayParties = bookings.filter(b => b.date === todayStr && b.status !== 'cancelled')
    const pendingReview = bookings.filter(b => {
      const hasPendingSlip = (b.members || []).some(m => m.slipStatus === 'pending_verification' && !m.paidDeposit)
      return b.status === 'pending' || hasPendingSlip
    })
    const lockedOrConfirmed = bookings.filter(b => b.status === 'locked' || b.status === 'confirmed')

    let totalDepositCollected = 0
    let paidMembersCount = 0
    bookings.forEach(b => {
      if (b.status === 'cancelled') return
      ;(b.members || []).forEach(m => {
        if (m.paidDeposit) {
          paidMembersCount += 1
          const amt = Number(m.depositPaidAmount) > 0 ? Number(m.depositPaidAmount) : (Number(b.depositAmount) || 0)
          totalDepositCollected += amt
        }
      })
    })

    return {
      todayCount: todayParties.length,
      nextTodayTime: todayParties[0]?.time || null,
      pendingCount: pendingReview.length,
      activeCount: lockedOrConfirmed.length,
      totalDeposit: totalDepositCollected,
      paidMembers: paidMembersCount,
    }
  }, [bookings, todayStr])

  // Status Counts for Tabs
  const statusCounts = useMemo(() => {
    const counts = { all: bookings.length, pending: 0, confirmed: 0, locked: 0, collapsed: 0, cancelled: 0 }
    bookings.forEach(b => {
      if (counts[b.status] !== undefined) counts[b.status] += 1
    })
    return counts
  }, [bookings])

  // Filtered & Searched Bookings
  const filteredBookings = useMemo(() => {
    let result = [...bookings]

    // Status filter
    if (statusFilter !== 'all') {
      result = result.filter(b => b.status === statusFilter)
    }

    // Date filter
    if (dateFilter === 'today') {
      result = result.filter(b => b.date === todayStr)
    } else if (dateFilter === 'upcoming') {
      result = result.filter(b => b.date >= todayStr && b.status !== 'cancelled')
    } else if (dateFilter === 'past') {
      result = result.filter(b => b.date < todayStr)
    }

    // Search query
    if (searchQuery.trim()) {
      const q = searchQuery.trim().toLowerCase()
      result = result.filter(b => {
        const game = (b.gameName || '').toLowerCase()
        const leader = (b.leaderName || '').toLowerCase()
        const room = (b.room || '').toLowerCase()
        const id = (b.id || '').toLowerCase()
        const date = (b.date || '').toLowerCase()
        return game.includes(q) || leader.includes(q) || room.includes(q) || id.includes(q) || date.includes(q)
      })
    }

    return result
  }, [bookings, statusFilter, dateFilter, searchQuery, todayStr])

  // Urgent pending slips across all bookings
  const pendingSlipsList = useMemo(() => {
    const list = []
    bookings.forEach(b => {
      ;(b.members || []).forEach(m => {
        if (m.slipStatus === 'pending_verification' && !m.paidDeposit && m.slipUrl) {
          list.push({ booking: b, member: m })
        }
      })
    })
    return list
  }, [bookings])

  if (loading) {
    return <div className="adm-loading"><div className="spinner" /></div>
  }

  return (
    <div style={{ fontFamily: "'Sarabun', sans-serif" }}>
      <style>{`
        @keyframes spin { to { transform: rotate(360deg); } }
        @keyframes pendingGlow { 0%, 100% { box-shadow: 0 0 0 0 rgba(245, 158, 11, 0.4); } 50% { box-shadow: 0 0 0 8px rgba(245, 158, 11, 0); } }
        @keyframes pulseDot { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: 0.4; transform: scale(0.85); } }
      `}</style>

      {/* ── 1. MASTER SYSTEM SWITCH & STATUS HEADER ── */}
      <div style={{
        background: bookingEnabled ? 'var(--surface-card)' : 'rgba(239, 68, 68, 0.05)',
        border: `1.5px solid ${bookingEnabled ? 'var(--border-default)' : 'rgba(239, 68, 68, 0.3)'}`,
        borderRadius: 16,
        padding: '16px 20px',
        marginBottom: 20,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        flexWrap: 'wrap',
        gap: 16,
        boxShadow: '0 2px 14px rgba(0, 0, 0, 0.04)',
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 14, minWidth: 260, flex: '1 1 auto' }}>
          <div style={{
            width: 46,
            height: 46,
            borderRadius: 12,
            background: bookingEnabled ? 'rgba(34, 197, 94, 0.12)' : 'rgba(239, 68, 68, 0.12)',
            color: bookingEnabled ? '#16a34a' : '#dc2626',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: 22,
            flexShrink: 0,
          }}>
            <i className={bookingEnabled ? 'fas fa-calendar-check' : 'fas fa-calendar-times'} />
          </div>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 3 }}>
              <span style={{ fontSize: 16, fontWeight: 900, color: 'var(--text-primary)', letterSpacing: '-0.01em' }}>
                ระบบจองและปาร์ตี้ (Booking & Party Command Center)
              </span>
              <span style={{
                fontSize: 11,
                fontWeight: 800,
                padding: '2px 10px',
                borderRadius: 20,
                background: bookingEnabled ? 'rgba(34, 197, 94, 0.15)' : 'rgba(239, 68, 68, 0.15)',
                color: bookingEnabled ? '#16a34a' : '#dc2626',
                border: `1px solid ${bookingEnabled ? 'rgba(34, 197, 94, 0.3)' : 'rgba(239, 68, 68, 0.3)'}`,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
              }}>
                <span style={{ width: 6, height: 6, borderRadius: '50%', background: bookingEnabled ? '#16a34a' : '#dc2626' }} />
                {bookingEnabled ? 'เปิดใช้งาน (Online)' : 'ปิดปรับปรุง (Offline)'}
              </span>
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-tertiary)', lineHeight: 1.4 }}>
              {bookingEnabled
                ? 'ระบบจองและค้นหาปาร์ตี้เปิดให้บริการปกติ เมนูจองและปาร์ตี้แสดงใน Navbar สำหรับผู้เล่นทุกคน'
                : 'ระบบจองปิดอยู่ เมนูถูกซ่อน และปุ่มจองจะแนะนำให้ผู้เล่นติดต่อ LINE @sofunclub แทน'}
            </div>
          </div>
        </div>

        {/* Action Toggle Button */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <button
            type="button"
            onClick={handleToggleBookingSystem}
            disabled={settingUpdating}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 8,
              padding: '10px 18px',
              borderRadius: 10,
              fontSize: 13,
              fontWeight: 800,
              cursor: settingUpdating ? 'wait' : 'pointer',
              border: `1px solid ${bookingEnabled ? 'rgba(239, 68, 68, 0.3)' : 'rgba(34, 197, 94, 0.4)'}`,
              background: bookingEnabled ? 'rgba(239, 68, 68, 0.08)' : '#16a34a',
              color: bookingEnabled ? '#dc2626' : '#ffffff',
              transition: 'all 0.18s ease',
            }}
          >
            {settingUpdating ? (
              <span className="spinner-sm" style={{ width: 14, height: 14, borderColor: 'currentColor', borderTopColor: 'transparent' }} />
            ) : (
              <i className={bookingEnabled ? 'fas fa-power-off' : 'fas fa-check-circle'} />
            )}
            <span>{bookingEnabled ? 'คลิกเพื่อปิดระบบจอง' : 'คลิกเพื่อเปิดระบบจอง'}</span>
          </button>
        </div>
      </div>

      {/* ── 2. EXECUTIVE KPI CARDS GRID ── */}
      <div style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
        gap: 14,
        marginBottom: 24,
      }}>
        {/* KPI 1: Today's Parties */}
        <div style={{
          padding: '16px 18px',
          borderRadius: 14,
          background: 'var(--surface-card)',
          border: '1px solid var(--border-default)',
          boxShadow: '0 2px 10px rgba(0,0,0,0.03)',
          display: 'flex',
          alignItems: 'center',
          gap: 14,
        }}>
          <div style={{
            width: 44,
            height: 44,
            borderRadius: 12,
            background: 'rgba(229, 9, 20, 0.1)',
            color: 'var(--crimson-500)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: 18,
            flexShrink: 0,
          }}>
            <i className="fas fa-calendar-day" />
          </div>
          <div>
            <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-tertiary)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
              รอบเกมวันนี้
            </div>
            <div style={{ fontSize: 22, fontWeight: 900, color: 'var(--text-primary)', lineHeight: 1.2, marginTop: 2 }}>
              {kpis.todayCount} <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-tertiary)' }}>ตี้</span>
            </div>
            <div style={{ fontSize: 10.5, color: 'var(--text-secondary)', marginTop: 2 }}>
              {kpis.nextTodayTime ? `คิวถัดไปเวลา ${kpis.nextTodayTime} น.` : 'ไม่มีรอบเกมในวันนี้'}
            </div>
          </div>
        </div>

        {/* KPI 2: Action Required / Pending Review */}
        <div style={{
          padding: '16px 18px',
          borderRadius: 14,
          background: kpis.pendingCount > 0 ? 'rgba(245, 158, 11, 0.05)' : 'var(--surface-card)',
          border: kpis.pendingCount > 0 ? '1.5px solid rgba(245, 158, 11, 0.4)' : '1px solid var(--border-default)',
          boxShadow: '0 2px 10px rgba(0,0,0,0.03)',
          display: 'flex',
          alignItems: 'center',
          gap: 14,
          animation: kpis.pendingCount > 0 ? 'pendingGlow 2.5s infinite' : 'none',
        }}>
          <div style={{
            width: 44,
            height: 44,
            borderRadius: 12,
            background: 'rgba(245, 158, 11, 0.15)',
            color: '#f59e0b',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: 18,
            flexShrink: 0,
          }}>
            <i className="fas fa-bell" />
          </div>
          <div>
            <div style={{ fontSize: 11, fontWeight: 700, color: '#f59e0b', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
              ต้องดำเนินการด่วน
            </div>
            <div style={{ fontSize: 22, fontWeight: 900, color: '#f59e0b', lineHeight: 1.2, marginTop: 2 }}>
              {kpis.pendingCount} <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-tertiary)' }}>รายการ</span>
            </div>
            <div style={{ fontSize: 10.5, color: 'var(--text-secondary)', marginTop: 2 }}>
              {pendingSlipsList.length > 0
                ? `มีสลิปรอตรวจ ${pendingSlipsList.length} ใบ`
                : 'รอตรวจสอบและยืนยันรอบ'}
            </div>
          </div>
        </div>

        {/* KPI 3: Locked & Confirmed */}
        <div style={{
          padding: '16px 18px',
          borderRadius: 14,
          background: 'var(--surface-card)',
          border: '1px solid var(--border-default)',
          boxShadow: '0 2px 10px rgba(0,0,0,0.03)',
          display: 'flex',
          alignItems: 'center',
          gap: 14,
        }}>
          <div style={{
            width: 44,
            height: 44,
            borderRadius: 12,
            background: 'rgba(16, 185, 129, 0.12)',
            color: '#10b981',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: 18,
            flexShrink: 0,
          }}>
            <i className="fas fa-shield-alt" />
          </div>
          <div>
            <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-tertiary)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
              พร้อมเล่น / ล็อกห้อง
            </div>
            <div style={{ fontSize: 22, fontWeight: 900, color: '#10b981', lineHeight: 1.2, marginTop: 2 }}>
              {kpis.activeCount} <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-tertiary)' }}>ตี้</span>
            </div>
            <div style={{ fontSize: 10.5, color: 'var(--text-secondary)', marginTop: 2 }}>
              ห้องพร้อมเล่นและมีผู้เล่นยืนยัน
            </div>
          </div>
        </div>

        {/* KPI 4: Total Deposit Collected */}
        <div style={{
          padding: '16px 18px',
          borderRadius: 14,
          background: 'var(--surface-card)',
          border: '1px solid var(--border-default)',
          boxShadow: '0 2px 10px rgba(0,0,0,0.03)',
          display: 'flex',
          alignItems: 'center',
          gap: 14,
        }}>
          <div style={{
            width: 44,
            height: 44,
            borderRadius: 12,
            background: 'rgba(59, 130, 246, 0.12)',
            color: '#3b82f6',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: 18,
            flexShrink: 0,
          }}>
            <i className="fas fa-coins" />
          </div>
          <div>
            <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-tertiary)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
              มัดจำที่จัดเก็บได้
            </div>
            <div style={{ fontSize: 22, fontWeight: 900, color: 'var(--text-primary)', lineHeight: 1.2, marginTop: 2 }}>
              ฿{kpis.totalDeposit.toLocaleString()}
            </div>
            <div style={{ fontSize: 10.5, color: 'var(--text-secondary)', marginTop: 2 }}>
              จากสมาชิกที่ชำระแล้ว {kpis.paidMembers} คน
            </div>
          </div>
        </div>
      </div>

      {/* ── 3. URGENT SLIPS VERIFICATION BANNER ── */}
      {pendingSlipsList.length > 0 && (
        <div style={{
          marginBottom: 24,
          padding: '16px 20px',
          borderRadius: 14,
          background: 'rgba(245, 158, 11, 0.08)',
          border: '1.5px solid rgba(245, 158, 11, 0.4)',
          boxShadow: '0 4px 16px rgba(245, 158, 11, 0.1)',
        }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{
                width: 8,
                height: 8,
                borderRadius: '50%',
                background: '#f59e0b',
                animation: 'pulseDot 1.2s infinite',
              }} />
              <span style={{ fontSize: 14, fontWeight: 800, color: '#f59e0b' }}>
                มีสลิปรอการตรวจสอบด่วน ({pendingSlipsList.length} ใบ)
              </span>
            </div>
            <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
              ตรวจสอบยอดเงินและสลิปเพื่อล็อกห้องให้ผู้เล่นทันที
            </span>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 12 }}>
            {pendingSlipsList.map(({ booking: b, member: m }) => (
              <div
                key={`${b.id}_${m.uid}`}
                style={{
                  padding: '10px 12px',
                  borderRadius: 10,
                  background: 'var(--surface-card)',
                  border: '1px solid var(--border-default)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 12,
                }}
              >
                {/* Clickable Slip Thumbnail */}
                <div
                  onClick={() => viewSlipImage(m.slipUrl)}
                  style={{
                    width: 52,
                    height: 52,
                    borderRadius: 8,
                    overflow: 'hidden',
                    background: '#000',
                    cursor: 'pointer',
                    flexShrink: 0,
                    border: '1px solid var(--border-default)',
                  }}
                  title="คลิกเพื่อขยายดูสลิปเต็มจอ"
                >
                  <img src={m.slipUrl} alt="slip" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                </div>

                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 12, fontWeight: 800, color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {m.name || m.uid}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {b.gameName} · {b.time || '13:00'}
                  </div>
                  <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                    <button
                      type="button"
                      onClick={() => handleVerifySlip(b.id, m.uid)}
                      style={{
                        padding: '4px 10px',
                        borderRadius: 6,
                        border: 'none',
                        background: '#10b981',
                        color: '#fff',
                        fontSize: 11,
                        fontWeight: 700,
                        cursor: 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                      }}
                    >
                      <i className="fas fa-check" /> อนุมัติ
                    </button>
                    <button
                      type="button"
                      onClick={() => handleRejectSlip(b.id, m.uid)}
                      style={{
                        padding: '4px 8px',
                        borderRadius: 6,
                        border: '1px solid rgba(239, 68, 68, 0.4)',
                        background: 'transparent',
                        color: '#ef4444',
                        fontSize: 11,
                        fontWeight: 700,
                        cursor: 'pointer',
                      }}
                    >
                      ปฏิเสธ
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ── 4. ROOM SCHEDULE MATRIX & TIMELINE CONTROLLER ── */}
      <RoomScheduleMatrix
        bookings={bookings}
        allGames={allGames}
        onSelectBooking={setEditModal}
        onQuickBook={(room, date) => {
          setMockInitial({ room, date, time: '13:00' })
          setMockModal(true)
        }}
      />

      {/* ── 5. PARTY LIST COMMAND CENTER & CONTROLS ── */}
      <div style={{
        background: 'var(--surface-card)',
        borderRadius: 16,
        border: '1px solid var(--border-default)',
        padding: '20px',
        boxShadow: '0 4px 24px rgba(0, 0, 0, 0.05)',
      }}>
        {/* Header & Quick Action Buttons */}
        <div style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 14,
          marginBottom: 18,
        }}>
          <div>
            <div style={{ fontSize: 17, fontWeight: 900, color: 'var(--text-primary)', letterSpacing: '-0.01em' }}>
              รายการปาร์ตี้ทั้งหมด ({filteredBookings.length} รายการ)
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-tertiary)', marginTop: 2 }}>
              จัดการย้ายหัวหน้าปาร์ตี้, เปลี่ยนเกม, คำนวณราคามัดจำใหม่, และตรวจสอบสมาชิก
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            {/* View Layout Toggle */}
            <div style={{
              display: 'flex',
              background: 'var(--surface-page)',
              padding: 3,
              borderRadius: 8,
              border: '1px solid var(--border-default)',
            }}>
              <button
                type="button"
                onClick={() => setViewLayout('cards')}
                title="มุมมองการ์ดสไตล์ Netflix"
                style={{
                  padding: '6px 10px',
                  borderRadius: 6,
                  border: 'none',
                  background: viewLayout === 'cards' ? 'var(--surface-card)' : 'transparent',
                  color: viewLayout === 'cards' ? 'var(--crimson-500)' : 'var(--text-tertiary)',
                  cursor: 'pointer',
                  fontSize: 13,
                }}
              >
                <i className="fas fa-th-large" />
              </button>
              <button
                type="button"
                onClick={() => setViewLayout('table')}
                title="มุมมองตารางกระชับ"
                style={{
                  padding: '6px 10px',
                  borderRadius: 6,
                  border: 'none',
                  background: viewLayout === 'table' ? 'var(--surface-card)' : 'transparent',
                  color: viewLayout === 'table' ? 'var(--crimson-500)' : 'var(--text-tertiary)',
                  cursor: 'pointer',
                  fontSize: 13,
                }}
              >
                <i className="fas fa-list" />
              </button>
            </div>

            {/* Mock Block Action */}
            <button
              type="button"
              onClick={() => {
                setMockInitial({ room: '', date: '', time: '13:00' })
                setMockModal(true)
              }}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 7,
                padding: '9px 16px',
                borderRadius: 10,
                border: 'none',
                background: '#f59e0b',
                color: '#fff',
                fontWeight: 800,
                fontSize: 12.5,
                cursor: 'pointer',
                boxShadow: '0 2px 8px rgba(245, 158, 11, 0.25)',
              }}
            >
              <i className="fas fa-lock" />
              <span>+ Mock Block (ล็อกห้อง)</span>
            </button>
          </div>
        </div>

        {/* Search & Filters Toolbar */}
        <div style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
          marginBottom: 20,
          padding: '14px',
          borderRadius: 12,
          background: 'var(--surface-elevated)',
          border: '1px solid var(--border-default)',
        }}>
          {/* Search Input Bar */}
          <div style={{ position: 'relative', width: '100%' }}>
            <i
              className="fas fa-search"
              style={{
                position: 'absolute',
                left: 14,
                top: '50%',
                transform: 'translateY(-50%)',
                color: 'var(--text-tertiary)',
                fontSize: 14,
              }}
            />
            <input
              type="text"
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              placeholder="ค้นหาชื่อเกม, หัวหน้าปาร์ตี้, ชื่อห้อง, วันที่, หรือรหัสการจอง..."
              style={{
                width: '100%',
                padding: '11px 40px 11px 38px',
                borderRadius: 10,
                border: '1px solid var(--border-default)',
                background: 'var(--surface-page)',
                color: 'var(--text-primary)',
                fontSize: 13,
                fontFamily: "'Sarabun', sans-serif",
                outline: 'none',
                boxSizing: 'border-box',
              }}
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                style={{
                  position: 'absolute',
                  right: 12,
                  top: '50%',
                  transform: 'translateY(-50%)',
                  background: 'none',
                  border: 'none',
                  color: 'var(--text-tertiary)',
                  cursor: 'pointer',
                  fontSize: 13,
                }}
              >
                <i className="fas fa-times-circle" />
              </button>
            )}
          </div>

          {/* Status Tabs with Exact Count Badges */}
          <div style={{
            display: 'flex',
            gap: 6,
            flexWrap: 'wrap',
            alignItems: 'center',
          }}>
            {[
              { key: 'all', label: 'ทั้งหมด', count: statusCounts.all, color: 'var(--crimson-500)' },
              { key: 'pending', label: 'รอยืนยัน', count: statusCounts.pending, color: '#f59e0b' },
              { key: 'confirmed', label: 'ยืนยันแล้ว', count: statusCounts.confirmed, color: '#3b82f6' },
              { key: 'locked', label: 'ล็อกห้อง', count: statusCounts.locked, color: '#10b981' },
              { key: 'collapsed', label: 'ปาร์ตี้ล่ม', count: statusCounts.collapsed, color: '#ef4444' },
              { key: 'cancelled', label: 'ยกเลิก', count: statusCounts.cancelled, color: '#64748b' },
            ].map(tabItem => {
              const active = statusFilter === tabItem.key
              return (
                <button
                  key={tabItem.key}
                  type="button"
                  onClick={() => setStatusFilter(tabItem.key)}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    padding: '6px 14px',
                    borderRadius: 20,
                    fontSize: 12,
                    fontWeight: active ? 800 : 600,
                    cursor: 'pointer',
                    border: active ? `1.5px solid ${tabItem.color}` : '1px solid var(--border-default)',
                    background: active ? tabItem.color + '1a' : 'var(--surface-page)',
                    color: active ? tabItem.color : 'var(--text-secondary)',
                    transition: 'all 0.15s ease',
                  }}
                >
                  <span>{tabItem.label}</span>
                  <span style={{
                    fontSize: 10,
                    fontWeight: 800,
                    padding: '1px 6px',
                    borderRadius: 10,
                    background: active ? tabItem.color : 'rgba(0,0,0,0.08)',
                    color: active ? '#fff' : 'var(--text-tertiary)',
                  }}>
                    {tabItem.count}
                  </span>
                </button>
              )
            })}

            {/* Date Quick Filter Strip */}
            <div style={{ marginLeft: 'auto', display: 'flex', gap: 4, flexWrap: 'wrap' }}>
              {[
                { key: 'all', label: 'ทุกวัน' },
                { key: 'today', label: 'วันนี้' },
                { key: 'upcoming', label: 'เร็วๆ นี้' },
                { key: 'past', label: 'อดีต' },
              ].map(df => (
                <button
                  key={df.key}
                  type="button"
                  onClick={() => setDateFilter(df.key)}
                  style={{
                    padding: '4px 10px',
                    borderRadius: 6,
                    border: 'none',
                    background: dateFilter === df.key ? 'var(--text-primary)' : 'transparent',
                    color: dateFilter === df.key ? 'var(--surface-card)' : 'var(--text-tertiary)',
                    fontSize: 11,
                    fontWeight: dateFilter === df.key ? 800 : 600,
                    cursor: 'pointer',
                  }}
                >
                  {df.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* ── 6. CARDS OR TABLE LIST CONTENT ── */}
        {filteredBookings.length === 0 ? (
          <div style={{
            padding: '48px 20px',
            textAlign: 'center',
            color: 'var(--text-tertiary)',
            background: 'var(--surface-elevated)',
            borderRadius: 12,
          }}>
            <i className="fas fa-search" style={{ fontSize: 32, marginBottom: 12, opacity: 0.4 }} />
            <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--text-secondary)' }}>
              ไม่พบการจองที่ตรงกับเงื่อนไขการค้นหา
            </div>
            <div style={{ fontSize: 12, marginTop: 4 }}>
              ลองเปลี่ยนสถานะหรือเคลียร์คำค้นหาเพื่อดูรายการทั้งหมด
            </div>
          </div>
        ) : viewLayout === 'cards' ? (
          /* Netflix Rich Cards Grid */
          <div style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fill, minmax(360px, 1fr))',
            gap: 16,
          }}>
            {filteredBookings.map(b => {
              const isMock = !!b.isMock
              const matchedGame = allGames.find(g => g.id === b.gameId || (g.title || g.name) === b.gameName)
              const coverImg = matchedGame?.image || b.gameImage || ''
              const roomColor = ROOM_COLORS_ADM[b.room] || '#888'
              const members = b.members || []
              const totalMembers = members.length
              const paidMembers = members.filter(m => m.paidDeposit)
              const paidCount = paidMembers.length
              const targetMax = b.maxMembers || 6

              // Check financial deltas
              const hasOwed = members.some(m => Number(m.depositOwed) > 0)
              const hasOverpaid = members.some(m => Number(m.cashierDiscount) > 0 || Number(m.depositOverpaid) > 0)
              const pendingSlips = members.filter(m => m.slipStatus === 'pending_verification' && !m.paidDeposit)

              return (
                <div
                  key={b.id}
                  style={{
                    borderRadius: 14,
                    background: 'var(--surface-page)',
                    border: '1px solid var(--border-default)',
                    overflow: 'hidden',
                    display: 'flex',
                    flexDirection: 'column',
                    boxShadow: '0 4px 16px rgba(0, 0, 0, 0.04)',
                    transition: 'transform 0.15s ease, box-shadow 0.15s ease',
                  }}
                  onMouseEnter={e => {
                    e.currentTarget.style.transform = 'translateY(-2px)'
                    e.currentTarget.style.boxShadow = '0 8px 24px rgba(0, 0, 0, 0.08)'
                  }}
                  onMouseLeave={e => {
                    e.currentTarget.style.transform = 'translateY(0)'
                    e.currentTarget.style.boxShadow = '0 4px 16px rgba(0, 0, 0, 0.04)'
                  }}
                >
                  {/* Top Info Banner */}
                  <div style={{
                    padding: '14px',
                    display: 'flex',
                    gap: 12,
                    alignItems: 'flex-start',
                    background: 'var(--surface-elevated)',
                    borderBottom: '1px solid var(--border-default)',
                  }}>
                    {/* Game Poster Cover */}
                    <div style={{
                      width: 58,
                      height: 78,
                      borderRadius: 8,
                      overflow: 'hidden',
                      background: '#141414',
                      flexShrink: 0,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      boxShadow: '0 4px 10px rgba(0,0,0,0.2)',
                    }}>
                      {coverImg ? (
                        <img
                          src={convertImg(coverImg, 140)}
                          alt="poster"
                          style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                        />
                      ) : (
                        <i className={isMock ? 'fas fa-lock' : 'fas fa-theater-masks'} style={{ color: 'var(--crimson-500)', fontSize: 22 }} />
                      )}
                    </div>

                    {/* Header Info */}
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginBottom: 4 }}>
                        <BookingStatusBadge status={b.status} />
                        {isMock && (
                          <span style={{
                            fontSize: 10,
                            fontWeight: 800,
                            padding: '1px 7px',
                            borderRadius: 10,
                            background: 'rgba(245,158,11,0.15)',
                            color: '#f59e0b',
                            border: '1px solid rgba(245,158,11,0.35)',
                          }}>
                            MOCK
                          </span>
                        )}
                        <span style={{ fontSize: 10, color: 'var(--text-tertiary)', fontFamily: 'monospace' }}>
                          #{b.id.slice(0, 8)}
                        </span>
                      </div>

                      <div style={{
                        fontSize: 15,
                        fontWeight: 900,
                        color: 'var(--text-primary)',
                        lineHeight: 1.25,
                        marginBottom: 6,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}>
                        {b.gameName || (isMock ? 'Mock Block' : '-')}
                      </div>

                      {/* Date, Time & Room Chips */}
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontSize: 11 }}>
                        <span style={{
                          padding: '2px 8px',
                          borderRadius: 6,
                          background: 'var(--surface-page)',
                          border: '1px solid var(--border-default)',
                          color: 'var(--text-secondary)',
                          fontWeight: 700,
                        }}>
                          <i className="fas fa-calendar-alt" style={{ marginRight: 4, opacity: 0.6 }} />
                          {formatThaiDateDisplay(b.date)}
                        </span>
                        {b.time && (
                          <span style={{
                            padding: '2px 8px',
                            borderRadius: 6,
                            background: 'var(--surface-page)',
                            border: '1px solid var(--border-default)',
                            color: 'var(--text-secondary)',
                            fontWeight: 700,
                          }}>
                            <i className="fas fa-clock" style={{ marginRight: 4, opacity: 0.6 }} />
                            {b.time} น.
                          </span>
                        )}
                        {b.room && (
                          <span style={{
                            padding: '2px 8px',
                            borderRadius: 6,
                            background: 'var(--surface-page)',
                            border: '1px solid var(--border-default)',
                            color: 'var(--text-secondary)',
                            fontWeight: 700,
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 4,
                          }}>
                            <span style={{ width: 6, height: 6, borderRadius: '50%', background: roomColor }} />
                            {b.room}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Body Content */}
                  <div style={{ padding: '14px', flex: 1, display: 'flex', flexDirection: 'column', gap: 10 }}>
                    {/* Leader Row */}
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <i className="fas fa-crown" style={{ color: '#f59e0b', fontSize: 12 }} />
                        <span style={{ fontWeight: 700, color: 'var(--text-tertiary)' }}>หัวหน้าตี้:</span>
                        <span style={{ fontWeight: 800, color: 'var(--text-primary)' }}>
                          {b.leaderName || '-'}
                        </span>
                      </div>
                      <span style={{
                        fontSize: 11,
                        fontWeight: 700,
                        color: 'var(--text-secondary)',
                      }}>
                        {totalMembers}/{targetMax} คน
                      </span>
                    </div>

                    {/* Member Avatars Overlap Row */}
                    {totalMembers > 0 && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                        <div style={{ display: 'flex', alignItems: 'center' }}>
                          {members.slice(0, 6).map((m, idx) => (
                            <div
                              key={m.uid || idx}
                              style={{
                                width: 26,
                                height: 26,
                                borderRadius: '50%',
                                background: m.paidDeposit ? '#10b981' : '#64748b',
                                color: '#fff',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                fontSize: 10,
                                fontWeight: 800,
                                border: '2px solid var(--surface-page)',
                                marginLeft: idx > 0 ? -6 : 0,
                                overflow: 'hidden',
                              }}
                              title={`${m.name || m.uid} · ${m.paidDeposit ? 'จ่ายมัดจำแล้ว' : 'ยังไม่จ่าย'}`}
                            >
                              {m.avatar ? (
                                <img src={m.avatar} alt="av" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                              ) : (
                                (m.name || 'M')[0].toUpperCase()
                              )}
                            </div>
                          ))}
                        </div>
                        {totalMembers > 6 && (
                          <span style={{ fontSize: 10, color: 'var(--text-tertiary)', fontWeight: 700 }}>
                            +{totalMembers - 6}
                          </span>
                        )}
                      </div>
                    )}

                    {/* Deposit Progress Bar */}
                    {!isMock && (
                      <div>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                          <span style={{ fontSize: 11, color: 'var(--text-tertiary)', fontWeight: 600 }}>
                            มัดจำ ฿{b.depositAmount || 0}/คน
                          </span>
                          <span style={{
                            fontSize: 11,
                            fontWeight: 800,
                            color: paidCount >= targetMax ? '#10b981' : '#3b82f6',
                          }}>
                            ชำระแล้ว {paidCount}/{totalMembers} คน
                          </span>
                        </div>
                        <div style={{ height: 6, borderRadius: 3, background: 'var(--surface-elevated)', overflow: 'hidden' }}>
                          <div style={{
                            height: '100%',
                            borderRadius: 3,
                            background: paidCount >= targetMax ? '#10b981' : '#3b82f6',
                            width: `${totalMembers > 0 ? (paidCount / totalMembers) * 100 : 0}%`,
                            transition: 'width 0.3s ease',
                          }} />
                        </div>
                      </div>
                    )}

                    {/* Financial Delta Badges */}
                    {(hasOwed || hasOverpaid) && (
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        {hasOwed && (
                          <span style={{
                            fontSize: 10,
                            fontWeight: 800,
                            padding: '2px 8px',
                            borderRadius: 6,
                            background: 'rgba(245, 158, 11, 0.15)',
                            color: '#f59e0b',
                            border: '1px solid rgba(245, 158, 11, 0.3)',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 4,
                          }}>
                            <i className="fas fa-exclamation-triangle" /> มียอดค้างชำระเพิ่ม
                          </span>
                        )}
                        {hasOverpaid && (
                          <span style={{
                            fontSize: 10,
                            fontWeight: 800,
                            padding: '2px 8px',
                            borderRadius: 6,
                            background: 'rgba(16, 185, 129, 0.15)',
                            color: '#10b981',
                            border: '1px solid rgba(16, 185, 129, 0.3)',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 4,
                          }}>
                            <i className="fas fa-tag" /> ได้รับส่วนลดแคชเชียร์
                          </span>
                        )}
                      </div>
                    )}

                    {/* Admin Note if any */}
                    {b.adminNote && (
                      <div style={{
                        fontSize: 11,
                        color: 'var(--text-tertiary)',
                        fontStyle: 'italic',
                        padding: '6px 10px',
                        borderRadius: 8,
                        background: 'var(--surface-elevated)',
                        display: 'flex',
                        alignItems: 'flex-start',
                        gap: 6,
                        lineHeight: 1.4,
                      }}>
                        <i className="fas fa-comment-alt" style={{ fontSize: 9, marginTop: 3, opacity: 0.6 }} />
                        <span>{b.adminNote}</span>
                      </div>
                    )}

                    {/* Pending Slips in Card */}
                    {pendingSlips.length > 0 && (
                      <div style={{
                        marginTop: 4,
                        padding: '8px 10px',
                        borderRadius: 8,
                        background: 'rgba(245, 158, 11, 0.08)',
                        border: '1px solid rgba(245, 158, 11, 0.3)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                      }}>
                        <span style={{ fontSize: 11, fontWeight: 700, color: '#f59e0b' }}>
                          <i className="fas fa-receipt" style={{ marginRight: 5 }} />มีสลิปรอตรวจ {pendingSlips.length} ใบ
                        </span>
                        <div style={{ display: 'flex', gap: 4 }}>
                          {pendingSlips.map(m => (
                            <button
                              key={m.uid}
                              type="button"
                              onClick={() => viewSlipImage(m.slipUrl)}
                              style={{
                                padding: '3px 8px',
                                borderRadius: 6,
                                border: '1px solid var(--border-default)',
                                background: 'var(--surface-card)',
                                color: 'var(--text-primary)',
                                fontSize: 10,
                                fontWeight: 700,
                                cursor: 'pointer',
                              }}
                            >
                              ดูสลิป
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Card Action Footer */}
                  <div style={{
                    padding: '10px 14px',
                    borderTop: '1px solid var(--border-default)',
                    background: 'var(--surface-elevated)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                  }}>
                    {/* Primary Button: Open Netflix Style Modal */}
                    <button
                      type="button"
                      onClick={() => setEditModal(b)}
                      style={{
                        flex: 1,
                        padding: '9px 14px',
                        borderRadius: 8,
                        border: 'none',
                        background: 'var(--crimson-500)',
                        color: '#ffffff',
                        fontWeight: 800,
                        fontSize: 12,
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: 7,
                        boxShadow: '0 2px 8px rgba(229, 9, 20, 0.25)',
                      }}
                    >
                      <i className="fas fa-sliders-h" />
                      <span>จัดการปาร์ตี้</span>
                    </button>

                    {/* Quick Confirm Button if pending */}
                    {b.status === 'pending' && (
                      <button
                        type="button"
                        onClick={() => setConfirmModal(b)}
                        style={{
                          padding: '9px 12px',
                          borderRadius: 8,
                          border: 'none',
                          background: '#3b82f6',
                          color: '#fff',
                          fontWeight: 800,
                          fontSize: 12,
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          gap: 5,
                        }}
                      >
                        <i className="fas fa-check" />
                        <span>ยืนยัน</span>
                      </button>
                    )}

                    {/* Delete Button */}
                    <button
                      type="button"
                      onClick={() => handleDelete(b.id)}
                      title="ลบการจอง"
                      style={{
                        width: 34,
                        height: 34,
                        borderRadius: 8,
                        border: '1px solid transparent',
                        background: 'transparent',
                        color: 'var(--text-tertiary)',
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        fontSize: 13,
                        transition: 'all 0.15s',
                      }}
                      onMouseEnter={e => {
                        e.currentTarget.style.color = '#ef4444'
                        e.currentTarget.style.background = 'rgba(239, 68, 68, 0.1)'
                      }}
                      onMouseLeave={e => {
                        e.currentTarget.style.color = 'var(--text-tertiary)'
                        e.currentTarget.style.background = 'transparent'
                      }}
                    >
                      <i className="fas fa-trash-alt" />
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        ) : (
          /* Table List View */
          <div style={{ overflowX: 'auto', WebkitOverflowScrolling: 'touch' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', minWidth: 800 }}>
              <thead>
                <tr style={{ borderBottom: '1.5px solid var(--border-default)', fontSize: 11, fontWeight: 800, color: 'var(--text-tertiary)', textTransform: 'uppercase' }}>
                  <th style={{ padding: '12px 10px' }}>เกม</th>
                  <th style={{ padding: '12px 10px' }}>ห้อง & วันเวลา</th>
                  <th style={{ padding: '12px 10px' }}>หัวหน้าตี้</th>
                  <th style={{ padding: '12px 10px' }}>สมาชิก & มัดจำ</th>
                  <th style={{ padding: '12px 10px' }}>สถานะ</th>
                  <th style={{ padding: '12px 10px', textAlign: 'right' }}>การจัดการ</th>
                </tr>
              </thead>
              <tbody>
                {filteredBookings.map(b => {
                  const isMock = !!b.isMock
                  const matchedGame = allGames.find(g => g.id === b.gameId || (g.title || g.name) === b.gameName)
                  const coverImg = matchedGame?.image || b.gameImage || ''
                  const members = b.members || []
                  const paidCount = members.filter(m => m.paidDeposit).length

                  return (
                    <tr
                      key={b.id}
                      style={{
                        borderBottom: '1px solid var(--border-default)',
                        fontSize: 12.5,
                        transition: 'background 0.1s',
                      }}
                      onMouseEnter={e => { e.currentTarget.style.background = 'var(--surface-elevated)' }}
                      onMouseLeave={e => { e.currentTarget.style.background = 'transparent' }}
                    >
                      {/* Game & Poster */}
                      <td style={{ padding: '12px 10px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                          <div style={{
                            width: 32,
                            height: 42,
                            borderRadius: 6,
                            overflow: 'hidden',
                            background: '#141414',
                            flexShrink: 0,
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                          }}>
                            {coverImg ? (
                              <img src={convertImg(coverImg, 80)} alt="poster" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                            ) : (
                              <i className="fas fa-dice" style={{ color: 'var(--crimson-500)', fontSize: 13 }} />
                            )}
                          </div>
                          <div>
                            <div style={{ fontWeight: 800, color: 'var(--text-primary)' }}>
                              {b.gameName || (isMock ? 'Mock Block' : '-')}
                            </div>
                            <div style={{ fontSize: 10, color: 'var(--text-tertiary)', fontFamily: 'monospace' }}>
                              #{b.id.slice(0, 8)}
                            </div>
                          </div>
                        </div>
                      </td>

                      {/* Room & DateTime */}
                      <td style={{ padding: '12px 10px' }}>
                        <div style={{ fontWeight: 700, color: 'var(--text-primary)' }}>
                          {formatThaiDateDisplay(b.date)} {b.time ? `(${b.time} น.)` : ''}
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: 4, marginTop: 2 }}>
                          <span style={{ width: 6, height: 6, borderRadius: '50%', background: ROOM_COLORS_ADM[b.room] || '#888' }} />
                          {b.room || '-'}
                        </div>
                      </td>

                      {/* Leader */}
                      <td style={{ padding: '12px 10px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 5, fontWeight: 700, color: 'var(--text-primary)' }}>
                          <i className="fas fa-crown" style={{ color: '#f59e0b', fontSize: 10 }} />
                          {b.leaderName || '-'}
                        </div>
                      </td>

                      {/* Members & Deposit */}
                      <td style={{ padding: '12px 10px' }}>
                        <div style={{ fontWeight: 700, color: paidCount >= (b.maxMembers || 6) ? '#10b981' : 'var(--text-primary)' }}>
                          จ่ายแล้ว {paidCount}/{members.length || (b.maxMembers || 6)} คน
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
                          มัดจำ ฿{b.depositAmount || 0}/คน
                        </div>
                      </td>

                      {/* Status */}
                      <td style={{ padding: '12px 10px' }}>
                        <BookingStatusBadge status={b.status} />
                      </td>

                      {/* Actions */}
                      <td style={{ padding: '12px 10px', textAlign: 'right' }}>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          <button
                            type="button"
                            onClick={() => setEditModal(b)}
                            style={{
                              padding: '6px 12px',
                              borderRadius: 6,
                              border: 'none',
                              background: 'var(--crimson-500)',
                              color: '#fff',
                              fontSize: 11,
                              fontWeight: 800,
                              cursor: 'pointer',
                            }}
                          >
                            จัดการ
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDelete(b.id)}
                            style={{
                              width: 28,
                              height: 28,
                              borderRadius: 6,
                              border: 'none',
                              background: 'transparent',
                              color: 'var(--text-tertiary)',
                              cursor: 'pointer',
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                            }}
                          >
                            <i className="fas fa-trash-alt" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* ── 7. MODALS ── */}
      {confirmModal && (
        <ConfirmBookingModal
          booking={confirmModal}
          adminUser={adminUser}
          onClose={() => setConfirmModal(null)}
          showToast={showToast}
        />
      )}

      {editModal && (
        <AdminManageBookingModal
          booking={editModal}
          allGames={allGames}
          onClose={() => setEditModal(null)}
          showToast={showToast}
          onUpdated={() => setEditModal(null)}
        />
      )}

      {mockModal && (
        <MockBookingModal
          adminUser={adminUser}
          onClose={() => setMockModal(false)}
          showToast={showToast}
          allGames={allGames}
          initialRoom={mockInitial.room}
          initialDate={mockInitial.date}
          initialTime={mockInitial.time}
        />
      )}
    </div>
  )
}


function EvaluationsTab({ showToast, allGames = [] }) {
  const [evaluations, setEvaluations] = useState([])
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')
  const [selectedGame, setSelectedGame] = useState('ALL')
  const [selectedDm, setSelectedDm] = useState('ALL')
  const [ratingFilter, setRatingFilter] = useState('ALL')
  const [deletingId, setDeletingId] = useState(null)

  useEffect(() => {
    const q = query(collection(db, 'evaluations'), orderBy('createdAt', 'desc'))
    const unsub = onSnapshot(q, snap => {
      setEvaluations(snap.docs.map(d => ({ id: d.id, ...d.data() })))
      setLoading(false)
    }, err => {
      console.warn('evaluations orderBy query error, falling back:', err)
      const fallbackUnsub = onSnapshot(collection(db, 'evaluations'), snap => {
        const list = snap.docs.map(d => ({ id: d.id, ...d.data() }))
        list.sort((a, b) => {
          const ta = a.createdAt?.toMillis?.() || (a.createdAt?.seconds ? a.createdAt.seconds * 1000 : 0)
          const tb = b.createdAt?.toMillis?.() || (b.createdAt?.seconds ? b.createdAt.seconds * 1000 : 0)
          return tb - ta
        })
        setEvaluations(list)
        setLoading(false)
      })
      return fallbackUnsub
    })
    return unsub
  }, [])

  const handleDelete = async (evalItem) => {
    if (!window.confirm(`คุณแน่ใจหรือไม่ว่าต้องการลบแบบประเมินของ "${evalItem.userName || 'ลูกค้า'}"?`)) return
    setDeletingId(evalItem.id)
    try {
      await deleteDoc(doc(db, 'evaluations', evalItem.id))
      showToast('ลบแบบประเมินสำเร็จ')
    } catch (err) {
      console.error('Delete evaluation error:', err)
      showToast('ลบไม่สำเร็จ: ' + err.message, 'error')
    } finally {
      setDeletingId(null)
    }
  }

  // Summary Metrics
  const totalCount = evaluations.length
  const avgGameRating = totalCount > 0
    ? (evaluations.reduce((s, e) => s + (Number(e.gameRating) || 0), 0) / totalCount).toFixed(1)
    : '0.0'
  const avgDmRating = totalCount > 0
    ? (evaluations.reduce((s, e) => s + (Number(e.dmRating) || 0), 0) / totalCount).toFixed(1)
    : '0.0'
  const withFeedbackCount = evaluations.filter(e => e.feedback && e.feedback.trim()).length

  // Unique Games & DMs for filter
  const gameOptions = Array.from(new Set(evaluations.map(e => e.scriptTitle).filter(Boolean))).sort()
  const dmOptions = Array.from(new Set(evaluations.map(e => e.dm).filter(Boolean))).sort()

  // DM Performance breakdown
  const dmStats = useMemo(() => {
    const map = {}
    evaluations.forEach(e => {
      const dm = e.dm || 'ไม่ระบุ DM'
      if (!map[dm]) map[dm] = { dm, count: 0, sumDm: 0, sumGame: 0 }
      map[dm].count++
      map[dm].sumDm += Number(e.dmRating) || 0
      map[dm].sumGame += Number(e.gameRating) || 0
    })
    return Object.values(map)
      .map(d => ({
        ...d,
        avgDm: (d.sumDm / d.count).toFixed(1),
        avgGame: (d.sumGame / d.count).toFixed(1),
      }))
      .sort((a, b) => b.count - a.count)
  }, [evaluations])

  // Filtered evaluations
  const filtered = evaluations.filter(e => {
    if (search.trim()) {
      const q = search.toLowerCase()
      const matchName = (e.userName || '').toLowerCase().includes(q)
      const matchGame = (e.scriptTitle || '').toLowerCase().includes(q)
      const matchDm = (e.dm || '').toLowerCase().includes(q)
      const matchFeedback = (e.feedback || '').toLowerCase().includes(q)
      const matchRoom = (e.room || '').toLowerCase().includes(q)
      if (!matchName && !matchGame && !matchDm && !matchFeedback && !matchRoom) return false
    }
    if (selectedGame !== 'ALL' && e.scriptTitle !== selectedGame) return false
    if (selectedDm !== 'ALL' && e.dm !== selectedDm) return false
    if (ratingFilter === '5' && (e.gameRating !== 5 && e.dmRating !== 5)) return false
    if (ratingFilter === '4+' && (e.gameRating < 4 || e.dmRating < 4)) return false
    if (ratingFilter === '3+' && (e.gameRating < 3 || e.dmRating < 3)) return false
    if (ratingFilter === 'low' && (e.gameRating >= 3 && e.dmRating >= 3)) return false

    return true
  })

  const renderStars = (score) => {
    const s = Math.round(Number(score) || 0)
    return (
      <span className="adm-eval-stars">
        {[1, 2, 3, 4, 5].map(i => (
          <i key={i} className={`fa-star ${i <= s ? 'fas active' : 'far'}`} />
        ))}
      </span>
    )
  }

  const formatEvalDate = (createdAt) => {
    if (!createdAt) return ' - '
    const dt = createdAt.toDate ? createdAt.toDate() : (createdAt.seconds ? new Date(createdAt.seconds * 1000) : new Date(createdAt))
    if (isNaN(dt.getTime())) return ' - '
    return dt.toLocaleDateString('th-TH', {
      day: 'numeric', month: 'short', year: 'numeric',
      hour: '2-digit', minute: '2-digit'
    })
  }

  if (loading) return <div className="adm-loading"><div className="spinner" /></div>

  return (
    <div className="adm-eval-root">
      {/* ── Summary KPI Cards ── */}
      <div className="adm-eval-kpi-grid">
        <div className="adm-eval-kpi-card gold">
          <div className="adm-eval-kpi-icon"><i className="fas fa-star" /></div>
          <div className="adm-eval-kpi-info">
            <div className="adm-eval-kpi-label">คะแนนเกมเฉลี่ย</div>
            <div className="adm-eval-kpi-value">{avgGameRating} <span className="adm-eval-kpi-max">/ 5.0</span></div>
            <div className="adm-eval-kpi-sub">{renderStars(avgGameRating)} จาก {totalCount} รีวิว</div>
          </div>
        </div>

        <div className="adm-eval-kpi-card pink">
          <div className="adm-eval-kpi-icon"><i className="fas fa-crown" /></div>
          <div className="adm-eval-kpi-info">
            <div className="adm-eval-kpi-label">คะแนน DM เฉลี่ย</div>
            <div className="adm-eval-kpi-value">{avgDmRating} <span className="adm-eval-kpi-max">/ 5.0</span></div>
            <div className="adm-eval-kpi-sub">{renderStars(avgDmRating)} จาก {totalCount} รีวิว</div>
          </div>
        </div>

        <div className="adm-eval-kpi-card blue">
          <div className="adm-eval-kpi-icon"><i className="fas fa-clipboard-check" /></div>
          <div className="adm-eval-kpi-info">
            <div className="adm-eval-kpi-label">แบบประเมินทั้งหมด</div>
            <div className="adm-eval-kpi-value">{totalCount} <span className="adm-eval-kpi-max">รายการ</span></div>
            <div className="adm-eval-kpi-sub">จากผู้เล่นที่ชำระเงินแล้ว</div>
          </div>
        </div>

        <div className="adm-eval-kpi-card green">
          <div className="adm-eval-kpi-icon"><i className="fas fa-comments" /></div>
          <div className="adm-eval-kpi-info">
            <div className="adm-eval-kpi-label">มีข้อเสนอแนะ</div>
            <div className="adm-eval-kpi-value">{withFeedbackCount} <span className="adm-eval-kpi-max">ข้อความ</span></div>
            <div className="adm-eval-kpi-sub">{totalCount > 0 ? Math.round((withFeedbackCount / totalCount) * 100) : 0}% ของผู้ประเมิน</div>
          </div>
        </div>
      </div>

      {/* ── DM Performance Leaderboard ── */}
      {dmStats.length > 0 && (
        <div className="adm-card" style={{ marginBottom: 16 }}>
          <div className="adm-card-header">
            <div className="adm-card-title">
              <i className="fas fa-award" style={{ color: '#ec4899' }} /> คะแนนรายบุคคล DM
            </div>
          </div>
          <div className="adm-eval-dm-list">
            {dmStats.map(stat => (
              <button
                key={stat.dm}
                className={`adm-eval-dm-chip${selectedDm === stat.dm ? ' active' : ''}`}
                onClick={() => setSelectedDm(prev => prev === stat.dm ? 'ALL' : stat.dm)}
              >
                <span className="adm-eval-dm-name"><i className="fas fa-user-circle" /> {stat.dm}</span>
                <span className="adm-eval-dm-score">{stat.avgDm} / 5</span>
                <span className="adm-eval-dm-count">({stat.count} รีวิว)</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* ── Filter and Search Bar ── */}
      <div className="adm-card">
        <div className="adm-card-header">
          <div className="adm-card-title">
            <i className="fas fa-list-alt" style={{ color: 'var(--crimson-500)' }} />
            รายการแบบประเมิน ({filtered.length})
          </div>
          {(selectedGame !== 'ALL' || selectedDm !== 'ALL' || ratingFilter !== 'ALL' || search) && (
            <button
              className="adm-btn-text"
              style={{ fontSize: 12, color: 'var(--crimson-500)', cursor: 'pointer', background: 'none', border: 'none', fontWeight: 700 }}
              onClick={() => {
                setSearch('')
                setSelectedGame('ALL')
                setSelectedDm('ALL')
                setRatingFilter('ALL')
              }}
            >
              <i className="fas fa-undo" /> ล้างตัวกรอง
            </button>
          )}
        </div>

        <div className="adm-eval-filter-bar">
          <div className="adm-eval-search-wrap">
            <i className="fas fa-search adm-eval-search-icon" />
            <input
              type="text"
              className="adm-search"
              placeholder="ค้นหาชื่อลูกค้า, ข้อความข้อเสนอแนะ, เกม, DM..."
              value={search}
              onChange={e => setSearch(e.target.value)}
              style={{ paddingLeft: 36, marginBottom: 0 }}
            />
            {search && (
              <button className="adm-search-clear-btn" onClick={() => setSearch('')}>
                <i className="fas fa-times" />
              </button>
            )}
          </div>

          <div className="adm-eval-selects">
            <select
              className="adm-eval-select"
              value={selectedGame}
              onChange={e => setSelectedGame(e.target.value)}
            >
              <option value="ALL">ทุกเกม</option>
              {gameOptions.map(g => (
                <option key={g} value={g}>{g}</option>
              ))}
            </select>

            <select
              className="adm-eval-select"
              value={selectedDm}
              onChange={e => setSelectedDm(e.target.value)}
            >
              <option value="ALL">ทุก DM</option>
              {dmOptions.map(d => (
                <option key={d} value={d}>{d}</option>
              ))}
            </select>

            <select
              className="adm-eval-select"
              value={ratingFilter}
              onChange={e => setRatingFilter(e.target.value)}
            >
              <option value="ALL">ทุกคะแนนดาว</option>
              <option value="5">5 ดาว</option>
              <option value="4+">4 ดาวขึ้นไป</option>
              <option value="3+">3 ดาวขึ้นไป</option>
              <option value="low">น้อยกว่า 3 ดาว</option>
            </select>
          </div>
        </div>

        {/* ── Evaluation Cards List ── */}
        <div className="adm-eval-list">
          {filtered.length === 0 ? (
            <div className="adm-empty">
              <i className="fas fa-comment-slash" />
              <span>ไม่พบแบบประเมินตามเงื่อนไขที่เลือก</span>
            </div>
          ) : (
            filtered.map(item => (
              <div key={item.id} className="adm-eval-item-card">
                <div className="adm-eval-item-top">
                  <div className="adm-eval-user">
                    <div className="adm-eval-avatar">
                      {item.userAvatar ? (
                        <img src={item.userAvatar} alt="" onError={e => e.currentTarget.style.display = 'none'} />
                      ) : (
                        <span>{(item.userName || '?')[0]}</span>
                      )}
                    </div>
                    <div>
                      <div className="adm-eval-user-name">{item.userName || 'ไม่ระบุชื่อ'}</div>
                      <div className="adm-eval-date">
                        <i className="fas fa-clock" /> {formatEvalDate(item.createdAt)}
                      </div>
                    </div>
                  </div>

                  <div className="adm-eval-tags">
                    {item.scriptTitle && (
                      <span className="adm-eval-tag game">
                        <i className="fas fa-scroll" /> {item.scriptTitle}
                      </span>
                    )}
                    {item.dm && (
                      <span className="adm-eval-tag dm">
                        <i className="fas fa-crown" /> {item.dm}
                      </span>
                    )}
                    {item.room && (
                      <span className="adm-eval-tag room">
                        <i className="fas fa-door-open" /> {item.room}
                      </span>
                    )}
                    <button
                      className="adm-eval-del-btn"
                      title="ลบแบบประเมิน"
                      disabled={deletingId === item.id}
                      onClick={() => handleDelete(item)}
                    >
                      <i className={`fas ${deletingId === item.id ? 'fa-spinner fa-spin' : 'fa-trash-alt'}`} />
                    </button>
                  </div>
                </div>

                <div className="adm-eval-scores-row">
                  <div className="adm-eval-score-block">
                    <span className="adm-eval-score-title">คะแนนเกม:</span>
                    <span className="adm-eval-score-val">
                      {renderStars(item.gameRating)}
                      <strong className="adm-eval-num">{item.gameRating}/5</strong>
                    </span>
                  </div>

                  <div className="adm-eval-score-block">
                    <span className="adm-eval-score-title">คะแนน DM:</span>
                    <span className="adm-eval-score-val">
                      {renderStars(item.dmRating)}
                      <strong className="adm-eval-num">{item.dmRating}/5</strong>
                    </span>
                  </div>
                </div>

                {item.feedback ? (
                  <div className="adm-eval-feedback-box">
                    <i className="fas fa-quote-left adm-eval-quote-icon" />
                    <p className="adm-eval-feedback-text">{item.feedback}</p>
                  </div>
                ) : (
                  <div className="adm-eval-feedback-empty">
                    <span>(ไม่มีข้อเสนอแนะเพิ่มเติม)</span>
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  )
}

const NAV_SECTIONS = [
  {
    label: 'ภาพรวม',
    items: [
      { key: 'dashboard',   icon: 'fa-chart-pie', label: 'Dashboard' },
      { key: 'history',     icon: 'fa-history',   label: 'ประวัติ & บิลย้อนหลัง' },
      { key: 'evaluations', icon: 'fa-star',      label: 'แบบประเมิน' },
    ],
  },
  {
    label: 'จัดการข้อมูล',
    items: [
      { key: 'scripts',  icon: 'fa-scroll',    label: 'สคริปต์' },
      { key: 'dm_picks', icon: 'fa-crown',     label: 'เกมที่ DM แนะนำ' },
      { key: 'members',  icon: 'fa-users',      label: 'สมาชิก' },
      { key: 'menu',     icon: 'fa-utensils',   label: 'เมนูอาหาร' },
    ],
  },
  {
    label: 'การจอง',
    items: [
      { key: 'bookings', icon: 'fa-calendar-check', label: 'จัดการการจอง' },
    ],
  },
  {
    label: 'กิจกรรม',
    items: [
      { key: 'krathong', icon: 'fa-water', label: 'จัดการกระทง' },
      { key: 'random', icon: 'fa-dharmachakra', label: 'วงล้อสุ่ม' },
      { key: 'allofuswilldie', icon: 'fa-user-secret', label: 'All of Us Will Die', href: '/allofuswilldie' },
      { key: 'handbook', icon: 'fa-book-open', label: 'คู่มือ DM (Handbook)', href: '/handbook' },
    ],
  },
  {
    label: 'ระบบ',
    items: [
      { key: 'payment',   icon: 'fa-mobile-alt',          label: 'การชำระเงิน' },
      { key: 'receipt',   icon: 'fa-file-invoice-dollar', label: 'แก้ไขบิล' },
      { key: 'promotion', icon: 'fa-bullhorn',             label: 'โปรโมชั่น' },
      { key: 'security',  icon: 'fa-shield-halved',       label: 'Cyber Security' },
      { key: 'data',      icon: 'fa-exclamation-triangle', label: 'จัดการข้อมูล' },
    ],
  },
]
const ALL_TABS = NAV_SECTIONS.flatMap(s => s.items)

// ─── Main AdminPage ───────────────────────────────────────────────────────────
export default function AdminPage({ showToast, openModal, openEdit, allGames = [], allParties = [] }) {
  const [isAdmin, setIsAdmin] = useState(false)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [members, setMembers] = useState([])
  const [tab, setTab] = useState('dashboard')
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [historyInitialMember, setHistoryInitialMember] = useState(null)
  const [lockout, setLockout] = useState({ locked: false, attempts: 0, remainingSeconds: 0 })

  useEffect(() => {
    const updateLockout = () => setLockout(checkBruteForceLockout())
    updateLockout()
    const timer = setInterval(updateLockout, 1000)
    return () => clearInterval(timer)
  }, [])

  useEffect(() => onAuthStateChanged(auth, user => setIsAdmin(!!user)), [])

  useEffect(() => {
    if (!isAdmin) return
    return onSnapshot(collection(db, 'members'), snap => {
      setMembers(snap.docs.map(d => ({ ...d.data(), id: d.id })))
    })
  }, [isAdmin])

  const handleLogin = async () => {
    if (!email || !password) { showToast('กรุณากรอกข้อมูล', 'error'); return }
    const currentLock = checkBruteForceLockout()
    if (currentLock.locked) {
      showToast('ระบบถูกระงับชั่วคราวเนื่องจากพยายามเข้าสู่ระบบผิดเกินกำหนด กรุณารอ ' + currentLock.remainingSeconds + ' วินาที', 'error')
      return
    }
    try {
      await signInWithEmailAndPassword(auth, email, password)
      recordSuccessfulLogin(email)
      showToast('เข้าสู่ระบบสำเร็จ')
    } catch {
      const res = recordFailedLogin(email)
      setLockout(res)
      if (res.locked) {
        showToast('เข้าสู่ระบบผิดเกิน 5 ครั้ง ระบบถูกระงับ 5 นาที เพื่อความปลอดภัย', 'error')
      } else {
        const remaining = 5 - res.attempts
        showToast('อีเมลหรือรหัสผ่านไม่ถูกต้อง (เหลือโอกาส ' + remaining + ' ครั้งก่อนระบบล็อก)', 'error')
      }
    }
  }

  const handleLogout = async () => { await signOut(auth); showToast('ออกจากระบบแล้ว') }

  const activeTab = ALL_TABS.find(t => t.key === tab)

  const goTab = (key) => { setTab(key); setSidebarOpen(false) }

  return (
    <div id="admin-page" className="page active">
      {!isAdmin ? (
        <div className="admin-login">
          <div className="login-logo">So<span>Fun</span></div>
          <div className="login-sub">Admin Panel · ระบบจัดการ</div>
          <div className="login-card">
            {lockout.locked && (
              <div style={{
                padding: '12px 14px',
                borderRadius: '10px',
                background: 'rgba(220, 38, 38, 0.1)',
                border: '1px solid rgba(220, 38, 38, 0.3)',
                color: '#dc2626',
                fontSize: '12px',
                fontWeight: '700',
                marginBottom: '16px',
                display: 'flex',
                alignItems: 'center',
                gap: '10px'
              }}>
                <i className="fas fa-lock" />
                <span>ระบบถูกระงับชั่วคราว กรุณารอ {lockout.remainingSeconds} วินาที</span>
              </div>
            )}
            <div className="form-group">
              <label className="form-label">อีเมล</label>
              <input className="form-input" type="email" placeholder="admin@sofun.com"
                value={email} onChange={e => setEmail(e.target.value)} />
            </div>
            <div className="form-group">
              <label className="form-label">รหัสผ่าน</label>
              <input className="form-input" type="password" placeholder="••••••••"
                value={password} onChange={e => setPassword(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && handleLogin()} />
            </div>
            <button className="adm-btn-red" style={{ width: '100%', padding: '14px', fontSize: '15px', borderRadius: '12px', marginTop: '8px', opacity: lockout.locked ? 0.6 : 1, cursor: lockout.locked ? 'not-allowed' : 'pointer' }}
              disabled={lockout.locked}
              onClick={handleLogin}>
              <i className="fas fa-sign-in-alt" /> เข้าสู่ระบบ
            </button>
          </div>
        </div>
      ) : (
        <div className="adm-layout">

          {/* ── Sidebar overlay (mobile) ── */}
          {sidebarOpen && <div className="adm-sidebar-overlay" onClick={() => setSidebarOpen(false)} />}

          {/* ── Sidebar ── */}
          <aside className={`adm-sidebar${sidebarOpen ? ' open' : ''}`}>
            <div className="adm-sidebar-brand">
              <div className="adm-sidebar-logo-text">So<span>Fun</span></div>
              <div className="adm-sidebar-sub-text">Admin Panel</div>
            </div>

            <nav className="adm-sidebar-nav">
              {NAV_SECTIONS.map(sec => (
                <div key={sec.label} className="adm-nav-section">
                  <div className="adm-nav-section-label">{sec.label}</div>
                  {sec.items.map(item => item.href ? (
                    <a
                      key={item.key}
                      href={item.href}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="adm-nav-btn"
                      style={{ textDecoration: 'none' }}
                    >
                      <span className="adm-nav-icon"><i className={`fas ${item.icon}`} /></span>
                      <span className="adm-nav-label">{item.label}</span>
                      <i className="fas fa-external-link-alt" style={{ fontSize: 9, opacity: 0.45, marginLeft: 'auto' }} />
                    </a>
                  ) : (
                    <button
                      key={item.key}
                      className={`adm-nav-btn${tab === item.key ? ' active' : ''}`}
                      onClick={() => goTab(item.key)}
                    >
                      <span className="adm-nav-icon"><i className={`fas ${item.icon}`} /></span>
                      <span className="adm-nav-label">{item.label}</span>
                      {tab === item.key && <span className="adm-nav-active-bar" />}
                    </button>
                  ))}
                </div>
              ))}
            </nav>

            <button className="adm-sidebar-logout" onClick={handleLogout}>
              <i className="fas fa-sign-out-alt" /> ออกจากระบบ
            </button>
          </aside>

          {/* ── Main content ── */}
          <main className="adm-content">

            {/* Top bar */}
            <div className="adm-topbar">
              <button className="adm-hamburger" onClick={() => setSidebarOpen(o => !o)}>
                <i className="fas fa-bars" />
              </button>
              <div className="adm-topbar-title">
                <i className={`fas ${activeTab?.icon}`} /> {activeTab?.label}
              </div>
              <div className="adm-topbar-actions">
                {tab === 'scripts' && (
                  <button className="adm-btn-red adm-btn-sm2" onClick={() => { setTab('scripts'); openModal() }}>
                    <i className="fas fa-plus" /> สคริปต์
                  </button>
                )}
              </div>
            </div>

            {/* Mobile tab scroll */}
            <div className="adm-mobile-tabs">
              {ALL_TABS.map(t => (
                <button key={t.key} className={`adm-mobile-tab${tab===t.key?' active':''}`} onClick={()=>goTab(t.key)}>
                  <i className={`fas ${t.icon}`} />
                  <span>{t.label}</span>
                </button>
              ))}
            </div>

            <div className="adm-content-body">
              {tab === 'dashboard'   && <DashboardTab allGames={allGames} members={members} onGoTab={goTab} />}
              {tab === 'history'     && (
                <HistoryTab
                  allGames={allGames}
                  members={members}
                  showToast={showToast}
                  initialMember={historyInitialMember}
                  onClearInitialMember={() => setHistoryInitialMember(null)}
                />
              )}
              {tab === 'evaluations' && <EvaluationsTab showToast={showToast} allGames={allGames} />}
              {tab === 'scripts'   && <ScriptsTab allGames={allGames} showToast={showToast} openModal={openModal} openEdit={openEdit} />}
              {tab === 'dm_picks'  && <DmRecommendationsTab showToast={showToast} allGames={allGames} />}
              {tab === 'members'   && (
                <MembersTab
                  members={members}
                  allGames={allGames}
                  showToast={showToast}
                  onViewMemberHistory={(m) => {
                    setHistoryInitialMember(m)
                    goTab('history')
                  }}
                />
              )}
              {tab === 'menu'      && <MenuTab showToast={showToast} />}
              {tab === 'bookings'  && <BookingsTab showToast={showToast} adminUser={isAdmin} allGames={allGames} />}
              {tab === 'krathong'  && <KrathongAdminTab showToast={showToast} />}
              {tab === 'random'    && <RandomWheelTab showToast={showToast} members={members} />}
              {tab === 'payment'   && <PaymentTab showToast={showToast} />}
              {tab === 'receipt'   && <ReceiptSettingsTab showToast={showToast} />}
              {tab === 'promotion' && <PromotionTab showToast={showToast} allGames={allGames} />}
              {tab === 'security'  && <SecurityTab showToast={showToast} />}
              {tab === 'data'      && <DataTab showToast={showToast} />}
            </div>
          </main>
        </div>
      )}
      <div style={{ height: '80px' }} />
    </div>
  )
}
