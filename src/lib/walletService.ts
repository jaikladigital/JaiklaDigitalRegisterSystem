import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  where,
} from 'firebase/firestore';
import { auth, db, handleFirestoreError, OperationType } from './firebase';
import {
  TicketPayload,
  TicketWalletReportSummary,
  WalletAccount,
  WalletNotifyLog,
  WalletNotifyPreference,
  WalletPaymentMethod,
  WalletStatus,
  WalletTransaction,
} from '../types';

export const WALLETS_COLLECTION = 'wallets';
export const WALLET_TX_COLLECTION = 'walletTransactions';
export const TICKET_WALLET_REPORTS_COLLECTION = 'ticketWalletReports';

export const DEFAULT_MAX_TOPUP_PER_TX = 50000;
export const DEFAULT_MAX_PAYMENT_PER_TX = 5000;
export const DEFAULT_REQUIRE_PIN_OVER_AMOUNT = 1000;
export const DEFAULT_NOTIFY_MODE = 'important_only' as const;
export const DEFAULT_NOTIFY_MIN_AMOUNT = 300;

const VALID_NOTIFY_PREFS: WalletNotifyPreference[] = [
  'default',
  'all',
  'important_only',
  'threshold',
  'digest_only',
];

function cleanNotifyPreference(pref?: string): WalletNotifyPreference {
  if (pref && VALID_NOTIFY_PREFS.includes(pref as WalletNotifyPreference)) {
    return pref as WalletNotifyPreference;
  }
  return 'default';
}

export function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function sanitizeIdSegment(raw: string | number): string {
  return String(raw).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
}

export function buildWalletId(ticketId: string, seatId: number): string {
  const safeTicket = sanitizeIdSegment(ticketId);
  const safeSeat = Math.max(0, Math.floor(Number(seatId) || 0));
  if (!safeTicket) {
    throw new Error('รหัสบัตรไม่ถูกต้อง');
  }
  return `${safeTicket}_${safeSeat}`.slice(0, 96);
}

export function generateSecureHex(byteLength = 16): string {
  const bytes = new Uint8Array(byteLength);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    throw new Error('เบราว์เซอร์นี้ไม่รองรับการสร้างรหัสความปลอดภัยแบบสุ่ม');
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function generateTxId(prefix = 'tx'): string {
  const safePrefix = sanitizeIdSegment(prefix) || 'tx';
  return `${safePrefix}_${Date.now()}_${generateSecureHex(8)}`;
}

export async function hashWalletPin(
  pin: string,
  salt: string,
  walletId: string,
): Promise<string> {
  if (!/^\d{4,6}$/.test(pin)) {
    throw new Error('รหัส PIN ต้องเป็นตัวเลข 4-6 หลัก');
  }
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new Error('เบราว์เซอร์นี้ไม่รองรับการเข้ารหัส PIN (Web Crypto)');
  }
  const encoder = new TextEncoder();
  const payload = encoder.encode(`${salt}:${walletId}:${pin}`);
  const digest = await crypto.subtle.digest('SHA-256', payload);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function verifyWalletPin(
  pin: string,
  wallet: WalletAccount,
): Promise<boolean> {
  if (!wallet.pinEnabled) return true;
  if (!wallet.pinHash || !wallet.pinSalt) return false;
  if (!/^\d{4,6}$/.test(pin)) return false;
  const computed = await hashWalletPin(pin, wallet.pinSalt, wallet.walletId);
  return timingSafeHexEqual(computed, wallet.pinHash);
}

export function validatePositiveAmount(rawAmount: number | string, maxAmount: number): number {
  const parsed = typeof rawAmount === 'string' ? Number(rawAmount.trim()) : Number(rawAmount);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error('กรุณาระบุจำนวนเงินที่มากกว่า 0 บาท');
  }
  const rounded = roundMoney(parsed);
  if (rounded <= 0) {
    throw new Error('จำนวนเงินไม่ถูกต้อง');
  }
  if (rounded > maxAmount) {
    throw new Error(`ยอดเงินต่อรายการต้องไม่เกิน ฿${maxAmount.toLocaleString()}`);
  }
  return rounded;
}

export function buildWalletQrPayload(wallet: WalletAccount): string {
  // Never store balance, PIN, phone, email, or LINE ID inside a QR code.
  return JSON.stringify({
    type: 'WALLET_PAY',
    v: 2,
    walletId: wallet.walletId,
    ticketId: wallet.ticketId,
    seatId: wallet.seatId,
    walletCode: wallet.walletCode,
  });
}

export interface ParsedWalletQr {
  kind: 'wallet_v2' | 'ticket_qr' | 'raw_ticket';
  walletId?: string;
  walletCode?: string;
  ticketId: string;
  tableId?: string;
  seatId?: number;
}

export function parseQrForWallet(raw: string): ParsedWalletQr {
  const trimmed = (raw || '').trim();
  if (!trimmed) {
    throw new Error('ไม่พบข้อมูลในคิวอาร์โค้ด');
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.type === 'WALLET_PAY' &&
      typeof parsed.walletId === 'string' &&
      typeof parsed.ticketId === 'string'
    ) {
      return {
        kind: 'wallet_v2',
        walletId: parsed.walletId,
        walletCode: typeof parsed.walletCode === 'string' ? parsed.walletCode : undefined,
        ticketId: parsed.ticketId,
        seatId: typeof parsed.seatId === 'number' ? parsed.seatId : undefined,
      };
    }
    if (parsed && typeof parsed === 'object' && typeof parsed.ticketId === 'string') {
      return {
        kind: 'ticket_qr',
        ticketId: parsed.ticketId,
        tableId: typeof parsed.tableId === 'string' ? parsed.tableId : undefined,
        seatId: typeof parsed.seatId === 'number' ? parsed.seatId : undefined,
      };
    }
  } catch {
    // Plain ticket ID fallback
  }
  return {
    kind: 'raw_ticket',
    ticketId: trimmed,
  };
}

function requireStaffAuth() {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('กรุณาเข้าสู่ระบบเจ้าหน้าที่/แอดมินก่อนทำรายการทางการเงิน');
  }
  return user;
}

function cleanNote(note?: string): string {
  return (note || '').trim().slice(0, 300);
}

function cleanEmail(email?: string): string {
  return (email || '').trim().slice(0, 160);
}

function cleanLineId(lineId?: string): string {
  return (lineId || '').trim().slice(0, 128);
}

function writeTicketReportInTx(
  tx: any,
  ticketId: string,
  tableId: string,
  prevReport: TicketWalletReportSummary | null,
  entry: WalletTransaction,
  ownerEmail: string,
  ownerLineUserId: string,
  now: any,
) {
  const safeTicketId = sanitizeIdSegment(ticketId);
  if (!safeTicketId) return;
  const reportRef = doc(db, TICKET_WALLET_REPORTS_COLLECTION, safeTicketId);
  const entryRef = doc(db, TICKET_WALLET_REPORTS_COLLECTION, safeTicketId, 'entries', entry.txId);

  const prevTop = Number(prevReport?.totalToppedUp) || 0;
  const prevSpent = Number(prevReport?.totalSpent) || 0;
  const prevRefund = Number(prevReport?.totalRefunded) || 0;
  const prevCount = Number(prevReport?.entryCount) || 0;

  const nextSummary: TicketWalletReportSummary = {
    ticketId: safeTicketId,
    userName: (entry.userName || prevReport?.userName || 'ผู้ร่วมงาน').slice(0, 120),
    tableId: (tableId || prevReport?.tableId || '-').slice(0, 64),
    totalToppedUp: entry.type === 'topup' ? roundMoney(prevTop + entry.amount) : prevTop,
    totalSpent: entry.type === 'payment' ? roundMoney(prevSpent + entry.amount) : prevSpent,
    totalRefunded: entry.type === 'refund' ? roundMoney(prevRefund + entry.amount) : prevRefund,
    entryCount: prevCount + 1,
    lastTxId: entry.txId,
    lastTxType: entry.type,
    lastAmount: entry.amount,
    lastBalanceAfter: entry.balanceAfter,
    ownerEmail: cleanEmail(ownerEmail || prevReport?.ownerEmail || ''),
    ownerLineUserId: cleanLineId(ownerLineUserId || prevReport?.ownerLineUserId || ''),
    updatedAt: now,
  };

  tx.set(entryRef, entry);
  tx.set(reportRef, nextSummary);
}

export async function getWallet(walletId: string): Promise<WalletAccount | null> {
  const path = `${WALLETS_COLLECTION}/${walletId}`;
  try {
    const snap = await getDoc(doc(db, WALLETS_COLLECTION, walletId));
    return snap.exists() ? (snap.data() as WalletAccount) : null;
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, path);
    throw err;
  }
}

export async function listWallets(maxCount = 200): Promise<WalletAccount[]> {
  try {
    const q = query(collection(db, WALLETS_COLLECTION), limit(maxCount));
    const snap = await getDocs(q);
    const items: WalletAccount[] = [];
    snap.forEach((d) => items.push(d.data() as WalletAccount));
    return items.sort((a, b) => (b.balance || 0) - (a.balance || 0));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, WALLETS_COLLECTION);
    throw err;
  }
}

export async function listWalletTransactions(maxCount = 150): Promise<WalletTransaction[]> {
  try {
    const q = query(
      collection(db, WALLET_TX_COLLECTION),
      orderBy('createdAt', 'desc'),
      limit(maxCount),
    );
    const snap = await getDocs(q);
    const items: WalletTransaction[] = [];
    snap.forEach((d) => items.push(d.data() as WalletTransaction));
    return items;
  } catch (err) {
    try {
      const fallbackSnap = await getDocs(query(collection(db, WALLET_TX_COLLECTION), limit(maxCount)));
      const items: WalletTransaction[] = [];
      fallbackSnap.forEach((d) => items.push(d.data() as WalletTransaction));
      return items.sort((a, b) => {
        const ta = a.createdAt?.toMillis?.() ?? 0;
        const tb = b.createdAt?.toMillis?.() ?? 0;
        return tb - ta;
      });
    } catch (fallbackErr) {
      handleFirestoreError(fallbackErr, OperationType.LIST, WALLET_TX_COLLECTION);
      throw fallbackErr;
    }
  }
}

export async function listTransactionsForWallet(
  walletId: string,
  maxCount = 50,
): Promise<WalletTransaction[]> {
  try {
    const q = query(
      collection(db, WALLET_TX_COLLECTION),
      where('walletId', '==', walletId),
      limit(maxCount),
    );
    const snap = await getDocs(q);
    const items: WalletTransaction[] = [];
    snap.forEach((d) => items.push(d.data() as WalletTransaction));
    return items.sort((a, b) => {
      const ta = a.createdAt?.toMillis?.() ?? 0;
      const tb = b.createdAt?.toMillis?.() ?? 0;
      return tb - ta;
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, `${WALLET_TX_COLLECTION}?walletId=${walletId}`);
    throw err;
  }
}

export async function getTicketWalletReport(ticketId: string): Promise<{
  summary: TicketWalletReportSummary | null;
  entries: WalletTransaction[];
  notifyLogs: WalletNotifyLog[];
}> {
  const safeId = sanitizeIdSegment(ticketId);
  if (!safeId) {
    return { summary: null, entries: [], notifyLogs: [] };
  }
  const basePath = `${TICKET_WALLET_REPORTS_COLLECTION}/${safeId}`;
  try {
    const [summarySnap, entriesSnap, logsSnap] = await Promise.all([
      getDoc(doc(db, TICKET_WALLET_REPORTS_COLLECTION, safeId)),
      getDocs(query(collection(db, TICKET_WALLET_REPORTS_COLLECTION, safeId, 'entries'), limit(200))),
      getDocs(query(collection(db, TICKET_WALLET_REPORTS_COLLECTION, safeId, 'notifyLogs'), limit(100))),
    ]);

    const entries: WalletTransaction[] = [];
    entriesSnap.forEach((d) => entries.push(d.data() as WalletTransaction));
    entries.sort((a, b) => {
      const ta = a.createdAt?.toMillis?.() ?? 0;
      const tb = b.createdAt?.toMillis?.() ?? 0;
      return tb - ta;
    });

    const notifyLogs: WalletNotifyLog[] = [];
    logsSnap.forEach((d) => notifyLogs.push(d.data() as WalletNotifyLog));
    notifyLogs.sort((a, b) => {
      const ta = a.createdAt?.toMillis?.() ?? 0;
      const tb = b.createdAt?.toMillis?.() ?? 0;
      return tb - ta;
    });

    return {
      summary: summarySnap.exists() ? (summarySnap.data() as TicketWalletReportSummary) : null,
      entries,
      notifyLogs,
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, basePath);
    throw err;
  }
}

export async function listTicketWalletReports(maxCount = 500): Promise<TicketWalletReportSummary[]> {
  try {
    const q = query(collection(db, TICKET_WALLET_REPORTS_COLLECTION), limit(maxCount));
    const snap = await getDocs(q);
    const items: TicketWalletReportSummary[] = [];
    snap.forEach((d) => items.push(d.data() as TicketWalletReportSummary));
    return items.sort((a, b) => {
      const ta = a.updatedAt?.toMillis?.() ?? 0;
      const tb = b.updatedAt?.toMillis?.() ?? 0;
      return tb - ta;
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, TICKET_WALLET_REPORTS_COLLECTION);
    throw err;
  }
}

export async function ensureWallet(params: {
  ticket: TicketPayload;
  seatId: number;
  ownerEmail?: string;
  ownerLineUserId?: string;
  notifyPreference?: WalletNotifyPreference;
}): Promise<WalletAccount> {
  const user = requireStaffAuth();
  const walletId = buildWalletId(params.ticket.id, params.seatId);
  const walletRef = doc(db, WALLETS_COLLECTION, walletId);

  try {
    return await runTransaction(db, async (tx) => {
      const existing = await tx.get(walletRef);
      if (existing.exists()) {
        return existing.data() as WalletAccount;
      }
      const newWallet: WalletAccount = {
        walletId,
        ticketId: params.ticket.id,
        seatId: Math.max(0, Math.floor(params.seatId)),
        tableId: params.ticket.tableId || '-',
        userName: (params.ticket.userName || 'ผู้ร่วมงาน').slice(0, 120),
        balance: 0,
        totalToppedUp: 0,
        totalSpent: 0,
        totalRefunded: 0,
        status: 'active',
        walletCode: generateSecureHex(16),
        pinEnabled: false,
        ownerEmail: cleanEmail(params.ownerEmail ?? params.ticket.email ?? ''),
        ownerLineUserId: cleanLineId(params.ownerLineUserId ?? ''),
        notifyPreference: cleanNotifyPreference(params.notifyPreference),
        version: 1,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
        updatedBy: user.uid,
      };
      tx.set(walletRef, newWallet);
      return newWallet;
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `${WALLETS_COLLECTION}/${walletId}`);
    throw err;
  }
}

export async function updateWalletContact(params: {
  walletId: string;
  ownerEmail: string;
  ownerLineUserId: string;
  notifyPreference?: WalletNotifyPreference;
}): Promise<WalletAccount> {
  const user = requireStaffAuth();
  const walletId = sanitizeIdSegment(params.walletId);
  const walletRef = doc(db, WALLETS_COLLECTION, walletId);
  const nextEmail = cleanEmail(params.ownerEmail);
  const nextLineId = cleanLineId(params.ownerLineUserId);
  const nextPref = params.notifyPreference ? cleanNotifyPreference(params.notifyPreference) : undefined;

  try {
    return await runTransaction(db, async (tx) => {
      const snap = await tx.get(walletRef);
      if (!snap.exists()) {
        throw new Error('ไม่พบกระเป๋าเงินในระบบ');
      }
      const current = snap.data() as WalletAccount;
      const version = (current.version || 0) + 1;
      const now = serverTimestamp();
      const resolvedPref = nextPref ?? cleanNotifyPreference(current.notifyPreference);

      tx.update(walletRef, {
        ownerEmail: nextEmail,
        ownerLineUserId: nextLineId,
        notifyPreference: resolvedPref,
        version,
        updatedAt: now,
        updatedBy: user.uid,
      });

      return {
        ...current,
        ownerEmail: nextEmail,
        ownerLineUserId: nextLineId,
        notifyPreference: resolvedPref,
        version,
        updatedAt: now,
        updatedBy: user.uid,
      };
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `${WALLETS_COLLECTION}/${walletId}`);
    throw err;
  }
}

export async function topUpWallet(params: {
  txId: string;
  ticket: TicketPayload;
  seatId: number;
  amount: number | string;
  paymentMethod: Extract<WalletPaymentMethod, 'cash' | 'transfer' | 'promptpay'>;
  referenceNote?: string;
  maxTopUpPerTx?: number;
  ownerEmail?: string;
  ownerLineUserId?: string;
  notifyPreference?: WalletNotifyPreference;
}): Promise<{ wallet: WalletAccount; transaction: WalletTransaction; deduplicated: boolean }> {
  const user = requireStaffAuth();
  const amount = validatePositiveAmount(params.amount, params.maxTopUpPerTx ?? DEFAULT_MAX_TOPUP_PER_TX);
  const walletId = buildWalletId(params.ticket.id, params.seatId);
  const safeTicketId = sanitizeIdSegment(params.ticket.id);
  const txId = sanitizeIdSegment(params.txId);
  if (!txId || !safeTicketId) throw new Error('รหัสอ้างอิงรายการ (Idempotency Key) ไม่ถูกต้อง');

  const walletRef = doc(db, WALLETS_COLLECTION, walletId);
  const txRef = doc(db, WALLET_TX_COLLECTION, txId);
  const reportRef = doc(db, TICKET_WALLET_REPORTS_COLLECTION, safeTicketId);

  try {
    return await runTransaction(db, async (tx) => {
      const existingTx = await tx.get(txRef);
      const walletSnap = await tx.get(walletRef);
      const reportSnap = await tx.get(reportRef);

      if (existingTx.exists()) {
        if (!walletSnap.exists()) {
          throw new Error('รายการนี้ถูกบันทึกแล้วแต่ไม่พบข้อมูลกระเป๋า');
        }
        return {
          wallet: walletSnap.data() as WalletAccount,
          transaction: existingTx.data() as WalletTransaction,
          deduplicated: true,
        };
      }

      const now = serverTimestamp();
      let balanceBefore = 0;
      let nextWallet: WalletAccount;
      const emailToSave = cleanEmail(
        params.ownerEmail ?? (walletSnap.exists() ? (walletSnap.data() as WalletAccount).ownerEmail : '') ?? params.ticket.email ?? '',
      );
      const lineToSave = cleanLineId(
        params.ownerLineUserId ?? (walletSnap.exists() ? (walletSnap.data() as WalletAccount).ownerLineUserId : '') ?? '',
      );

      if (walletSnap.exists()) {
        const current = walletSnap.data() as WalletAccount;
        if (current.status === 'closed') {
          throw new Error('กระเป๋าเงินนี้ถูกปิดการใช้งานแล้ว ไม่สามารถเติมเงินได้');
        }
        balanceBefore = roundMoney(current.balance || 0);
        const balanceAfter = roundMoney(balanceBefore + amount);
        nextWallet = {
          ...current,
          tableId: params.ticket.tableId || current.tableId,
          userName: (params.ticket.userName || current.userName).slice(0, 120),
          balance: balanceAfter,
          totalToppedUp: roundMoney((current.totalToppedUp || 0) + amount),
          ownerEmail: emailToSave || current.ownerEmail || params.ticket.email || '',
          ownerLineUserId: lineToSave || current.ownerLineUserId || '',
          version: (current.version || 0) + 1,
          updatedAt: now,
          updatedBy: user.uid,
        };
        tx.update(walletRef, {
          tableId: nextWallet.tableId,
          userName: nextWallet.userName,
          balance: nextWallet.balance,
          totalToppedUp: nextWallet.totalToppedUp,
          version: nextWallet.version,
          updatedAt: now,
          updatedBy: user.uid,
        });
      } else {
        nextWallet = {
          walletId,
          ticketId: params.ticket.id,
          seatId: Math.max(0, Math.floor(params.seatId)),
          tableId: params.ticket.tableId || '-',
          userName: (params.ticket.userName || 'ผู้ร่วมงาน').slice(0, 120),
          balance: amount,
          totalToppedUp: amount,
          totalSpent: 0,
          totalRefunded: 0,
          status: 'active',
          walletCode: generateSecureHex(16),
          pinEnabled: false,
          ownerEmail: emailToSave || cleanEmail(params.ticket.email),
          ownerLineUserId: lineToSave,
          notifyPreference: cleanNotifyPreference(params.notifyPreference),
          version: 1,
          createdAt: now,
          updatedAt: now,
          updatedBy: user.uid,
        };
        tx.set(walletRef, nextWallet);
      }

      const ledgerEntry: WalletTransaction = {
        txId,
        walletId,
        ticketId: nextWallet.ticketId,
        seatId: nextWallet.seatId,
        userName: nextWallet.userName,
        type: 'topup',
        amount,
        balanceBefore,
        balanceAfter: nextWallet.balance,
        boothId: 'DESK',
        boothName: 'จุดเติมเงิน (Cashless Desk)',
        paymentMethod: params.paymentMethod,
        referenceNote: cleanNote(params.referenceNote),
        staffUid: user.uid,
        staffEmail: user.email || '',
        createdAt: now,
      };
      tx.set(txRef, ledgerEntry);

      writeTicketReportInTx(
        tx,
        safeTicketId,
        nextWallet.tableId,
        reportSnap.exists() ? (reportSnap.data() as TicketWalletReportSummary) : null,
        ledgerEntry,
        nextWallet.ownerEmail || '',
        nextWallet.ownerLineUserId || '',
        now,
      );

      return { wallet: nextWallet, transaction: ledgerEntry, deduplicated: false };
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `${WALLETS_COLLECTION}/${walletId}`);
    throw err;
  }
}

export async function chargeWalletAtBooth(params: {
  txId: string;
  walletId: string;
  expectedWalletCode?: string;
  boothId: string;
  boothName: string;
  amount: number | string;
  pin?: string;
  referenceNote?: string;
  maxPaymentPerTx?: number;
}): Promise<{ wallet: WalletAccount; transaction: WalletTransaction; deduplicated: boolean }> {
  const user = requireStaffAuth();
  const amount = validatePositiveAmount(
    params.amount,
    params.maxPaymentPerTx ?? DEFAULT_MAX_PAYMENT_PER_TX,
  );
  const walletId = sanitizeIdSegment(params.walletId);
  const txId = sanitizeIdSegment(params.txId);
  if (!walletId || !txId) {
    throw new Error('ข้อมูลรายการชำระเงินไม่ถูกต้อง');
  }

  const walletRef = doc(db, WALLETS_COLLECTION, walletId);
  const txRef = doc(db, WALLET_TX_COLLECTION, txId);

  try {
    const preSnap = await getDoc(walletRef);
    if (!preSnap.exists()) {
      throw new Error('ยังไม่มีกระเป๋าเงิน Cashless สำหรับบัตรนี้ กรุณาติดต่อจุดเติมเงิน');
    }
    const preWallet = preSnap.data() as WalletAccount;
    if (params.expectedWalletCode && preWallet.walletCode !== params.expectedWalletCode) {
      throw new Error('คิวอาร์โค้ดนี้ถูกยกเลิกหรือออกรหัสใหม่แล้ว กรุณาใช้บัตร Wallet QR ล่าสุด');
    }
    if (preWallet.status === 'frozen') {
      throw new Error('กระเป๋าเงินนี้ถูกอายัดชั่วคราว (Frozen) ไม่สามารถตัดเงินได้');
    }
    if (preWallet.status === 'closed') {
      throw new Error('กระเป๋าเงินนี้ถูกปิดใช้งานแล้ว');
    }
    if (preWallet.pinEnabled) {
      const ok = await verifyWalletPin((params.pin || '').trim(), preWallet);
      if (!ok) {
        throw new Error('รหัส PIN ไม่ถูกต้อง กรุณาให้เจ้าของบัตรกรอกใหม่อีกครั้ง');
      }
    }

    const safeTicketId = sanitizeIdSegment(preWallet.ticketId);
    const reportRef = doc(db, TICKET_WALLET_REPORTS_COLLECTION, safeTicketId);

    return await runTransaction(db, async (tx) => {
      const existingTx = await tx.get(txRef);
      const walletSnap = await tx.get(walletRef);
      const reportSnap = await tx.get(reportRef);

      if (existingTx.exists()) {
        if (!walletSnap.exists()) {
          throw new Error('รายการถูกตัดเงินไปแล้วแต่ไม่พบกระเป๋า');
        }
        return {
          wallet: walletSnap.data() as WalletAccount,
          transaction: existingTx.data() as WalletTransaction,
          deduplicated: true,
        };
      }

      if (!walletSnap.exists()) {
        throw new Error('ไม่พบกระเป๋าเงินในระบบ');
      }
      const current = walletSnap.data() as WalletAccount;
      if (params.expectedWalletCode && current.walletCode !== params.expectedWalletCode) {
        throw new Error('คิวอาร์โค้ดถูกเปลี่ยนรหัสใหม่ระหว่างทำรายการ กรุณาสแกนใหม่');
      }
      if (current.status !== 'active') {
        throw new Error('กระเป๋าเงินไม่ได้อยู่ในสถานะใช้งานได้ (Active)');
      }

      const balanceBefore = roundMoney(current.balance || 0);
      if (balanceBefore < amount) {
        throw new Error(
          `ยอดเงินคงเหลือไม่เพียงพอ (คงเหลือ ฿${balanceBefore.toLocaleString('th-TH', { minimumFractionDigits: 2 })} / ต้องชำระ ฿${amount.toLocaleString('th-TH', { minimumFractionDigits: 2 })})`,
        );
      }

      const balanceAfter = roundMoney(balanceBefore - amount);
      const totalSpent = roundMoney((current.totalSpent || 0) + amount);
      const now = serverTimestamp();
      const version = (current.version || 0) + 1;

      tx.update(walletRef, {
        balance: balanceAfter,
        totalSpent,
        version,
        updatedAt: now,
        updatedBy: user.uid,
      });

      const nextWallet: WalletAccount = {
        ...current,
        balance: balanceAfter,
        totalSpent,
        version,
        updatedAt: now,
        updatedBy: user.uid,
      };

      const ledgerEntry: WalletTransaction = {
        txId,
        walletId,
        ticketId: current.ticketId,
        seatId: current.seatId,
        userName: current.userName,
        type: 'payment',
        amount,
        balanceBefore,
        balanceAfter,
        boothId: params.boothId,
        boothName: params.boothName.slice(0, 120),
        paymentMethod: 'wallet',
        referenceNote: cleanNote(params.referenceNote),
        staffUid: user.uid,
        staffEmail: user.email || '',
        createdAt: now,
      };
      tx.set(txRef, ledgerEntry);

      writeTicketReportInTx(
        tx,
        safeTicketId,
        current.tableId,
        reportSnap.exists() ? (reportSnap.data() as TicketWalletReportSummary) : null,
        ledgerEntry,
        current.ownerEmail || '',
        current.ownerLineUserId || '',
        now,
      );

      return { wallet: nextWallet, transaction: ledgerEntry, deduplicated: false };
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `${WALLETS_COLLECTION}/${walletId}`);
    throw err;
  }
}

export async function refundWallet(params: {
  txId: string;
  walletId: string;
  amount: number | string;
  paymentMethod: Extract<WalletPaymentMethod, 'cash' | 'transfer' | 'promptpay'>;
  referenceNote?: string;
}): Promise<{ wallet: WalletAccount; transaction: WalletTransaction }> {
  const user = requireStaffAuth();
  const amount = validatePositiveAmount(params.amount, DEFAULT_MAX_TOPUP_PER_TX);
  const walletId = sanitizeIdSegment(params.walletId);
  const txId = sanitizeIdSegment(params.txId);
  const walletRef = doc(db, WALLETS_COLLECTION, walletId);
  const txRef = doc(db, WALLET_TX_COLLECTION, txId);

  try {
    const preSnap = await getDoc(walletRef);
    if (!preSnap.exists()) {
      throw new Error('ไม่พบกระเป๋าเงินในระบบ');
    }
    const safeTicketId = sanitizeIdSegment((preSnap.data() as WalletAccount).ticketId);
    const reportRef = doc(db, TICKET_WALLET_REPORTS_COLLECTION, safeTicketId);

    return await runTransaction(db, async (tx) => {
      const existingTx = await tx.get(txRef);
      const walletSnap = await tx.get(walletRef);
      const reportSnap = await tx.get(reportRef);
      if (existingTx.exists() && walletSnap.exists()) {
        return {
          wallet: walletSnap.data() as WalletAccount,
          transaction: existingTx.data() as WalletTransaction,
        };
      }
      if (!walletSnap.exists()) {
        throw new Error('ไม่พบกระเป๋าเงินในระบบ');
      }
      const current = walletSnap.data() as WalletAccount;
      const balanceBefore = roundMoney(current.balance || 0);
      if (balanceBefore < amount) {
        throw new Error(`ไม่สามารถคืนเงินเกินยอดคงเหลือ (คงเหลือ ฿${balanceBefore.toLocaleString()})`);
      }
      const balanceAfter = roundMoney(balanceBefore - amount);
      const totalRefunded = roundMoney((current.totalRefunded || 0) + amount);
      const version = (current.version || 0) + 1;
      const now = serverTimestamp();

      tx.update(walletRef, {
        balance: balanceAfter,
        totalRefunded,
        version,
        updatedAt: now,
        updatedBy: user.uid,
      });

      const nextWallet: WalletAccount = {
        ...current,
        balance: balanceAfter,
        totalRefunded,
        version,
        updatedAt: now,
        updatedBy: user.uid,
      };

      const ledgerEntry: WalletTransaction = {
        txId,
        walletId,
        ticketId: current.ticketId,
        seatId: current.seatId,
        userName: current.userName,
        type: 'refund',
        amount,
        balanceBefore,
        balanceAfter,
        boothId: 'DESK',
        boothName: 'จุดคืนเงิน (Refund Desk)',
        paymentMethod: params.paymentMethod,
        referenceNote: cleanNote(params.referenceNote),
        staffUid: user.uid,
        staffEmail: user.email || '',
        createdAt: now,
      };
      tx.set(txRef, ledgerEntry);

      writeTicketReportInTx(
        tx,
        safeTicketId,
        current.tableId,
        reportSnap.exists() ? (reportSnap.data() as TicketWalletReportSummary) : null,
        ledgerEntry,
        current.ownerEmail || '',
        current.ownerLineUserId || '',
        now,
      );

      return { wallet: nextWallet, transaction: ledgerEntry };
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `${WALLETS_COLLECTION}/${walletId}`);
    throw err;
  }
}

export async function updateWalletStatus(params: {
  txId: string;
  walletId: string;
  status: WalletStatus;
  referenceNote?: string;
}): Promise<{ wallet: WalletAccount; transaction: WalletTransaction }> {
  const user = requireStaffAuth();
  const walletId = sanitizeIdSegment(params.walletId);
  const txId = sanitizeIdSegment(params.txId);
  const walletRef = doc(db, WALLETS_COLLECTION, walletId);
  const txRef = doc(db, WALLET_TX_COLLECTION, txId);

  try {
    const preSnap = await getDoc(walletRef);
    if (!preSnap.exists()) {
      throw new Error('ไม่พบกระเป๋าเงินในระบบ');
    }
    const safeTicketId = sanitizeIdSegment((preSnap.data() as WalletAccount).ticketId);
    const reportRef = doc(db, TICKET_WALLET_REPORTS_COLLECTION, safeTicketId);

    return await runTransaction(db, async (tx) => {
      const walletSnap = await tx.get(walletRef);
      const reportSnap = await tx.get(reportRef);
      if (!walletSnap.exists()) {
        throw new Error('ไม่พบกระเป๋าเงินในระบบ');
      }
      const current = walletSnap.data() as WalletAccount;
      const version = (current.version || 0) + 1;
      const now = serverTimestamp();

      tx.update(walletRef, {
        status: params.status,
        version,
        updatedAt: now,
        updatedBy: user.uid,
      });

      const entry: WalletTransaction = {
        txId,
        walletId,
        ticketId: current.ticketId,
        seatId: current.seatId,
        userName: current.userName,
        type: params.status === 'frozen' ? 'freeze' : 'unfreeze',
        amount: 0,
        balanceBefore: roundMoney(current.balance || 0),
        balanceAfter: roundMoney(current.balance || 0),
        boothId: 'ADMIN',
        boothName: 'ความปลอดภัยกระเป๋าเงิน',
        paymentMethod: 'system',
        referenceNote: cleanNote(
          params.referenceNote || (params.status === 'frozen' ? 'อายัดบัตรชั่วคราว' : 'ปลดอายัด/เปลี่ยนสถานะ'),
        ),
        staffUid: user.uid,
        staffEmail: user.email || '',
        createdAt: now,
      };
      tx.set(txRef, entry);

      writeTicketReportInTx(
        tx,
        safeTicketId,
        current.tableId,
        reportSnap.exists() ? (reportSnap.data() as TicketWalletReportSummary) : null,
        entry,
        current.ownerEmail || '',
        current.ownerLineUserId || '',
        now,
      );

      return {
        wallet: { ...current, status: params.status, version, updatedAt: now, updatedBy: user.uid },
        transaction: entry,
      };
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `${WALLETS_COLLECTION}/${walletId}`);
    throw err;
  }
}

export async function setWalletPin(params: {
  txId: string;
  walletId: string;
  pin: string | null;
}): Promise<{ wallet: WalletAccount; transaction: WalletTransaction }> {
  const user = requireStaffAuth();
  const walletId = sanitizeIdSegment(params.walletId);
  const txId = sanitizeIdSegment(params.txId);
  const walletRef = doc(db, WALLETS_COLLECTION, walletId);
  const txRef = doc(db, WALLET_TX_COLLECTION, txId);

  const pinEnabled = params.pin !== null && params.pin.trim() !== '';
  let pinSalt = '';
  let pinHash = '';
  if (pinEnabled && params.pin) {
    pinSalt = generateSecureHex(16);
    pinHash = await hashWalletPin(params.pin.trim(), pinSalt, walletId);
  }

  try {
    const preSnap = await getDoc(walletRef);
    if (!preSnap.exists()) {
      throw new Error('ไม่พบกระเป๋าเงินในระบบ');
    }
    const safeTicketId = sanitizeIdSegment((preSnap.data() as WalletAccount).ticketId);
    const reportRef = doc(db, TICKET_WALLET_REPORTS_COLLECTION, safeTicketId);

    return await runTransaction(db, async (tx) => {
      const walletSnap = await tx.get(walletRef);
      const reportSnap = await tx.get(reportRef);
      if (!walletSnap.exists()) {
        throw new Error('ไม่พบกระเป๋าเงินในระบบ');
      }
      const current = walletSnap.data() as WalletAccount;
      const version = (current.version || 0) + 1;
      const now = serverTimestamp();

      tx.update(walletRef, {
        pinEnabled,
        pinSalt,
        pinHash,
        version,
        updatedAt: now,
        updatedBy: user.uid,
      });

      const entry: WalletTransaction = {
        txId,
        walletId,
        ticketId: current.ticketId,
        seatId: current.seatId,
        userName: current.userName,
        type: 'pin_update',
        amount: 0,
        balanceBefore: roundMoney(current.balance || 0),
        balanceAfter: roundMoney(current.balance || 0),
        boothId: 'ADMIN',
        boothName: 'ตั้งค่าความปลอดภัย PIN',
        paymentMethod: 'system',
        referenceNote: pinEnabled ? 'เปิดใช้งาน/เปลี่ยนรหัส PIN' : 'ปิดใช้งานรหัส PIN',
        staffUid: user.uid,
        staffEmail: user.email || '',
        createdAt: now,
      };
      tx.set(txRef, entry);

      writeTicketReportInTx(
        tx,
        safeTicketId,
        current.tableId,
        reportSnap.exists() ? (reportSnap.data() as TicketWalletReportSummary) : null,
        entry,
        current.ownerEmail || '',
        current.ownerLineUserId || '',
        now,
      );

      return {
        wallet: {
          ...current,
          pinEnabled,
          pinSalt,
          pinHash,
          version,
          updatedAt: now,
          updatedBy: user.uid,
        },
        transaction: entry,
      };
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `${WALLETS_COLLECTION}/${walletId}`);
    throw err;
  }
}

export async function rotateWalletCode(params: {
  txId: string;
  walletId: string;
  referenceNote?: string;
}): Promise<{ wallet: WalletAccount; transaction: WalletTransaction }> {
  const user = requireStaffAuth();
  const walletId = sanitizeIdSegment(params.walletId);
  const txId = sanitizeIdSegment(params.txId);
  const newCode = generateSecureHex(16);
  const walletRef = doc(db, WALLETS_COLLECTION, walletId);
  const txRef = doc(db, WALLET_TX_COLLECTION, txId);

  try {
    const preSnap = await getDoc(walletRef);
    if (!preSnap.exists()) {
      throw new Error('ไม่พบกระเป๋าเงินในระบบ');
    }
    const safeTicketId = sanitizeIdSegment((preSnap.data() as WalletAccount).ticketId);
    const reportRef = doc(db, TICKET_WALLET_REPORTS_COLLECTION, safeTicketId);

    return await runTransaction(db, async (tx) => {
      const walletSnap = await tx.get(walletRef);
      const reportSnap = await tx.get(reportRef);
      if (!walletSnap.exists()) {
        throw new Error('ไม่พบกระเป๋าเงินในระบบ');
      }
      const current = walletSnap.data() as WalletAccount;
      const version = (current.version || 0) + 1;
      const now = serverTimestamp();

      tx.update(walletRef, {
        walletCode: newCode,
        version,
        updatedAt: now,
        updatedBy: user.uid,
      });

      const entry: WalletTransaction = {
        txId,
        walletId,
        ticketId: current.ticketId,
        seatId: current.seatId,
        userName: current.userName,
        type: 'code_rotate',
        amount: 0,
        balanceBefore: roundMoney(current.balance || 0),
        balanceAfter: roundMoney(current.balance || 0),
        boothId: 'ADMIN',
        boothName: 'ออกรหัส Wallet QR ใหม่',
        paymentMethod: 'system',
        referenceNote: cleanNote(params.referenceNote || 'ยกเลิก QR เดิมและสร้างรหัสใหม่'),
        staffUid: user.uid,
        staffEmail: user.email || '',
        createdAt: now,
      };
      tx.set(txRef, entry);

      writeTicketReportInTx(
        tx,
        safeTicketId,
        current.tableId,
        reportSnap.exists() ? (reportSnap.data() as TicketWalletReportSummary) : null,
        entry,
        current.ownerEmail || '',
        current.ownerLineUserId || '',
        now,
      );

      return {
        wallet: { ...current, walletCode: newCode, version, updatedAt: now, updatedBy: user.uid },
        transaction: entry,
      };
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `${WALLETS_COLLECTION}/${walletId}`);
    throw err;
  }
}
