import React, { useEffect, useMemo, useState, useCallback, useRef } from 'react';
import QRCode from 'qrcode';
import {
  Wallet,
  PlusCircle,
  RotateCcw,
  ShieldCheck,
  ShieldAlert,
  Lock,
  Unlock,
  KeyRound,
  QrCode,
  Download,
  RefreshCw,
  Search,
  History,
  FileSpreadsheet,
  CheckCircle2,
  AlertCircle,
  Loader2,
  X,
  ArrowUpRight,
  ArrowDownLeft,
  SlidersHorizontal,
  Mail,
  MessageSquare,
  FileText,
  Send,
  BellOff,
  Users,
} from 'lucide-react';
import {
  EventBooth,
  TicketPayload,
  TicketWalletReportSummary,
  WalletAccount,
  WalletNotifyLog,
  WalletNotifyMode,
  WalletNotifyPreference,
  WalletTransaction,
} from '../types';
import TaxReceiptSettingsPanel from './TaxReceiptSettingsPanel';
import {
  buildWalletId,
  buildWalletQrPayload,
  DEFAULT_MAX_PAYMENT_PER_TX,
  DEFAULT_MAX_TOPUP_PER_TX,
  DEFAULT_NOTIFY_MIN_AMOUNT,
  DEFAULT_NOTIFY_MODE,
  DEFAULT_REQUIRE_PIN_OVER_AMOUNT,
  ensureWallet,
  generateTxId,
  getTicketWalletReport,
  listTicketWalletReports,
  listWallets,
  listWalletTransactions,
  refundWallet,
  rotateWalletCode,
  setWalletPin,
  topUpWallet,
  updateWalletContact,
  updateWalletStatus,
} from '../lib/walletService';
import {
  BulkSummaryItemResult,
  dispatchWalletNotifications,
  isValidEmail,
  isValidLinePushUserId,
  resolveEffectiveNotifyMode,
  sendBulkEventSummaries,
  sendTicketStatementEmail,
  WALLET_NOTIFY_MODE_LABELS,
  WALLET_NOTIFY_PREF_LABELS,
} from '../lib/walletNotifications';

interface AdminWalletTabProps {
  tickets: TicketPayload[];
  booths?: EventBooth[];
  localConfig: any;
  onSaveWalletSettings: (settings: Partial<{
    walletMaxPaymentPerTx: number;
    walletMaxTopUpPerTx: number;
    walletRequirePinOverAmount: number;
    walletNotifyEmailEnabled: boolean;
    walletNotifyLineEnabled: boolean;
    walletNotifyMode: WalletNotifyMode;
    walletNotifyMinAmount: number;
    taxReceiptEnabled: boolean;
    taxReceiptRequireMerchantDetails: boolean;
    taxReceiptIncludeIdOnCustomerReceipt: boolean;
    taxReceiptMaskPersonalId: boolean;
  }>) => Promise<void>;
  onNotify: (msg: string, type?: 'success' | 'error' | 'warning' | 'info') => void;
}

const QUICK_TOPUP_AMOUNTS = [200, 500, 1000, 2000, 5000];

const TX_TYPE_META: Record<
  WalletTransaction['type'],
  { label: string; badgeClass: string }
> = {
  topup: { label: 'เติมเงิน', badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  payment: { label: 'จ่ายบูธ', badgeClass: 'bg-rose-50 text-rose-700 border-rose-200' },
  refund: { label: 'คืนเงิน', badgeClass: 'bg-amber-50 text-amber-700 border-amber-200' },
  freeze: { label: 'อายัดบัตร', badgeClass: 'bg-red-50 text-red-700 border-red-200' },
  unfreeze: { label: 'ปลดอายัด/เปลี่ยนสถานะ', badgeClass: 'bg-sky-50 text-sky-700 border-sky-200' },
  pin_update: { label: 'ตั้งค่า PIN', badgeClass: 'bg-indigo-50 text-indigo-700 border-indigo-200' },
  code_rotate: { label: 'ออก QR ใหม่', badgeClass: 'bg-violet-50 text-violet-700 border-violet-200' },
};

const formatTHB = (value: number) =>
  `฿${(Number(value) || 0).toLocaleString('th-TH', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

const formatTimestamp = (ts: any): string => {
  if (!ts) return '-';
  try {
    const date = typeof ts.toDate === 'function' ? ts.toDate() : new Date(ts);
    if (Number.isNaN(date.getTime())) return '-';
    return date.toLocaleString('th-TH', {
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '-';
  }
};

export default function AdminWalletTab({
  tickets,
  booths = [],
  localConfig,
  onSaveWalletSettings,
  onNotify,
}: AdminWalletTabProps) {
  const [wallets, setWallets] = useState<WalletAccount[]>([]);
  const [transactions, setTransactions] = useState<WalletTransaction[]>([]);
  const [isLoadingData, setIsLoadingData] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [ticketSearch, setTicketSearch] = useState('');
  const [selectedTicketId, setSelectedTicketId] = useState<string>('');
  const [selectedSeatId, setSelectedSeatId] = useState<number>(1);
  const [actionBusy, setActionBusy] = useState(false);

  // Top-up form state with per-draft idempotency key
  const [topUpAmount, setTopUpAmount] = useState('500');
  const [topUpMethod, setTopUpMethod] = useState<'cash' | 'transfer' | 'promptpay'>('cash');
  const [topUpNote, setTopUpNote] = useState('');
  const [topUpDraftTxId, setTopUpDraftTxId] = useState(() => generateTxId('topup'));

  // Refund form state
  const [refundAmount, setRefundAmount] = useState('');
  const [refundMethod, setRefundMethod] = useState<'cash' | 'transfer' | 'promptpay'>('cash');
  const [refundNote, setRefundNote] = useState('');
  const [refundDraftTxId, setRefundDraftTxId] = useState(() => generateTxId('refund'));

  // PIN management state
  const [pinInput, setPinInput] = useState('');
  const [showPinForm, setShowPinForm] = useState(false);

  // QR preview modal state
  const [qrModalData, setQrModalData] = useState<{
    wallet: WalletAccount;
    cardDataUrl: string;
  } | null>(null);

  // Confirmation modal (avoid window.confirm)
  const [confirmModal, setConfirmModal] = useState<{
    title: string;
    message: string;
    confirmLabel: string;
    danger?: boolean;
    onConfirm: () => Promise<void>;
  } | null>(null);

  // Ledger filter state
  const [ledgerTypeFilter, setLedgerTypeFilter] = useState<string>('all');
  const [ledgerSearch, setLedgerSearch] = useState('');

  // Security & notification settings state
  const [maxPaymentInput, setMaxPaymentInput] = useState(
    String(localConfig?.walletMaxPaymentPerTx ?? DEFAULT_MAX_PAYMENT_PER_TX),
  );
  const [maxTopUpInput, setMaxTopUpInput] = useState(
    String(localConfig?.walletMaxTopUpPerTx ?? DEFAULT_MAX_TOPUP_PER_TX),
  );
  const [requirePinOverInput, setRequirePinOverInput] = useState(
    String(localConfig?.walletRequirePinOverAmount ?? DEFAULT_REQUIRE_PIN_OVER_AMOUNT),
  );
  const [notifyEmailEnabled, setNotifyEmailEnabled] = useState(
    localConfig?.walletNotifyEmailEnabled !== false,
  );
  const [notifyLineEnabled, setNotifyLineEnabled] = useState(
    localConfig?.walletNotifyLineEnabled !== false,
  );
  const [notifyMode, setNotifyMode] = useState<WalletNotifyMode>(
    (localConfig?.walletNotifyMode as WalletNotifyMode) || DEFAULT_NOTIFY_MODE,
  );
  const [notifyMinAmountInput, setNotifyMinAmountInput] = useState(
    String(localConfig?.walletNotifyMinAmount ?? DEFAULT_NOTIFY_MIN_AMOUNT),
  );
  const [isSavingSettings, setIsSavingSettings] = useState(false);

  // Per-ticket contact, notification preference & statement report state
  const [contactEmailInput, setContactEmailInput] = useState('');
  const [contactLineIdInput, setContactLineIdInput] = useState('');
  const [contactNotifyPref, setContactNotifyPref] = useState<WalletNotifyPreference>('default');
  const [isSavingContact, setIsSavingContact] = useState(false);
  const [ticketReport, setTicketReport] = useState<{
    summary: TicketWalletReportSummary | null;
    entries: WalletTransaction[];
    notifyLogs: WalletNotifyLog[];
  }>({ summary: null, entries: [], notifyLogs: [] });
  const [isLoadingReport, setIsLoadingReport] = useState(false);
  const [isSendingStatement, setIsSendingStatement] = useState(false);

  // Bulk End-of-Event Summary sender state
  const [bulkReports, setBulkReports] = useState<TicketWalletReportSummary[]>([]);
  const [bulkLoadedOnce, setBulkLoadedOnce] = useState(false);
  const [isLoadingBulkReports, setIsLoadingBulkReports] = useState(false);
  const [bulkSelectedIds, setBulkSelectedIds] = useState<Set<string>>(new Set());
  const [bulkSendEmail, setBulkSendEmail] = useState(true);
  const [bulkSendLine, setBulkSendLine] = useState(true);
  const [bulkSearch, setBulkSearch] = useState('');
  const [isBulkSending, setIsBulkSending] = useState(false);
  const bulkCancelRef = useRef(false);
  const [bulkProgress, setBulkProgress] = useState<{
    done: number;
    total: number;
    sentEmail: number;
    sentLine: number;
    failed: number;
    skipped: number;
    cancelled?: boolean;
  } | null>(null);
  const [bulkResults, setBulkResults] = useState<BulkSummaryItemResult[]>([]);

  useEffect(() => {
    setMaxPaymentInput(String(localConfig?.walletMaxPaymentPerTx ?? DEFAULT_MAX_PAYMENT_PER_TX));
    setMaxTopUpInput(String(localConfig?.walletMaxTopUpPerTx ?? DEFAULT_MAX_TOPUP_PER_TX));
    setRequirePinOverInput(
      String(localConfig?.walletRequirePinOverAmount ?? DEFAULT_REQUIRE_PIN_OVER_AMOUNT),
    );
    setNotifyEmailEnabled(localConfig?.walletNotifyEmailEnabled !== false);
    setNotifyLineEnabled(localConfig?.walletNotifyLineEnabled !== false);
    setNotifyMode((localConfig?.walletNotifyMode as WalletNotifyMode) || DEFAULT_NOTIFY_MODE);
    setNotifyMinAmountInput(String(localConfig?.walletNotifyMinAmount ?? DEFAULT_NOTIFY_MIN_AMOUNT));
  }, [
    localConfig?.walletMaxPaymentPerTx,
    localConfig?.walletMaxTopUpPerTx,
    localConfig?.walletRequirePinOverAmount,
    localConfig?.walletNotifyEmailEnabled,
    localConfig?.walletNotifyLineEnabled,
    localConfig?.walletNotifyMode,
    localConfig?.walletNotifyMinAmount,
  ]);

  const refreshData = useCallback(async () => {
    setIsLoadingData(true);
    setLoadError(null);
    try {
      const [wList, txList] = await Promise.all([listWallets(300), listWalletTransactions(200)]);
      setWallets(wList);
      setTransactions(txList);
    } catch (err: any) {
      setLoadError(
        err?.message ||
          'ไม่สามารถโหลดข้อมูลกระเป๋าเงินได้ (กรุณาตรวจสอบว่าเข้าสู่ระบบด้วยบัญชีแอดมิน/สตาฟที่ได้รับสิทธิ์แล้ว)',
      );
    } finally {
      setIsLoadingData(false);
    }
  }, []);

  useEffect(() => {
    refreshData();
  }, [refreshData]);

  const walletById = useMemo(() => {
    const map = new Map<string, WalletAccount>();
    wallets.forEach((w) => map.set(w.walletId, w));
    return map;
  }, [wallets]);

  const stats = useMemo(() => {
    let totalBalance = 0;
    let totalToppedUp = 0;
    let totalSpent = 0;
    let totalRefunded = 0;
    let frozenCount = 0;
    wallets.forEach((w) => {
      totalBalance += Number(w.balance) || 0;
      totalToppedUp += Number(w.totalToppedUp) || 0;
      totalSpent += Number(w.totalSpent) || 0;
      totalRefunded += Number(w.totalRefunded) || 0;
      if (w.status === 'frozen') frozenCount += 1;
    });
    return {
      count: wallets.length,
      frozenCount,
      totalBalance,
      totalToppedUp,
      totalSpent,
      totalRefunded,
    };
  }, [wallets]);

  const filteredTickets = useMemo(() => {
    const q = ticketSearch.trim().toLowerCase();
    const paidTickets = (tickets || []).filter((t) => t && t.id && !t.isMock);
    if (!q) return paidTickets.slice(0, 40);
    return paidTickets
      .filter((t) => {
        const hay = `${t.userName || ''} ${t.tableId || ''} ${t.phone || ''} ${t.id || ''}`.toLowerCase();
        return hay.includes(q);
      })
      .slice(0, 40);
  }, [tickets, ticketSearch]);

  const selectedTicket = useMemo(
    () => (tickets || []).find((t) => t.id === selectedTicketId) || null,
    [tickets, selectedTicketId],
  );

  const selectedWalletId = useMemo(() => {
    if (!selectedTicket) return '';
    try {
      return buildWalletId(selectedTicket.id, selectedSeatId);
    } catch {
      return '';
    }
  }, [selectedTicket, selectedSeatId]);

  const selectedWallet = selectedWalletId ? walletById.get(selectedWalletId) || null : null;

  const refreshTicketReport = useCallback(async (ticketId: string) => {
    if (!ticketId) {
      setTicketReport({ summary: null, entries: [], notifyLogs: [] });
      return;
    }
    setIsLoadingReport(true);
    try {
      const data = await getTicketWalletReport(ticketId);
      setTicketReport(data);
    } catch {
      setTicketReport({ summary: null, entries: [], notifyLogs: [] });
    } finally {
      setIsLoadingReport(false);
    }
  }, []);

  useEffect(() => {
    if (selectedTicket) {
      setContactEmailInput(selectedWallet?.ownerEmail || selectedTicket.email || '');
      setContactLineIdInput(selectedWallet?.ownerLineUserId || '');
      setContactNotifyPref(selectedWallet?.notifyPreference || 'default');
      refreshTicketReport(selectedTicket.id);
    } else {
      setContactEmailInput('');
      setContactLineIdInput('');
      setContactNotifyPref('default');
      setTicketReport({ summary: null, entries: [], notifyLogs: [] });
    }
  }, [
    selectedTicket?.id,
    selectedWallet?.ownerEmail,
    selectedWallet?.ownerLineUserId,
    selectedWallet?.notifyPreference,
    refreshTicketReport,
  ]);

  const handleSelectTicket = (ticket: TicketPayload) => {
    setSelectedTicketId(ticket.id);
    const firstSeat = ticket.seatIds && ticket.seatIds.length > 0 ? ticket.seatIds[0] : 1;
    setSelectedSeatId(firstSeat);
    setTopUpDraftTxId(generateTxId('topup'));
    setRefundDraftTxId(generateTxId('refund'));
    setPinInput('');
    setShowPinForm(false);
  };

  const notifyAfterTx = async (tx: WalletTransaction, wallet: WalletAccount) => {
    const emailToUse = (contactEmailInput || wallet.ownerEmail || selectedTicket?.email || '').trim();
    const lineToUse = (contactLineIdInput || wallet.ownerLineUserId || '').trim();
    try {
      const res = await dispatchWalletNotifications({
        tx,
        wallet: { ...wallet, notifyPreference: wallet.notifyPreference || contactNotifyPref },
        recipientEmail: emailToUse,
        recipientLineUserId: lineToUse,
        config: localConfig,
      });
      const sentParts: string[] = [];
      if (res.email.status === 'sent') sentParts.push('อีเมล ✓');
      if (res.line.status === 'sent') sentParts.push('LINE ✓');
      if (res.suppressedByPolicy) {
        onNotify('บันทึกรายงานบัตรแล้ว (งดส่งแจ้งเตือนรายครั้งตามโหมดลดการรบกวน)', 'info');
      } else if (sentParts.length > 0) {
        onNotify(`ส่งรายงานแจ้งเตือนสำเร็จ (${sentParts.join(', ')})`, 'info');
      }
      if (selectedTicket) {
        await refreshTicketReport(selectedTicket.id);
      }
    } catch (err) {
      console.error('Wallet notification dispatch failed:', err);
    }
  };

  const handleSaveContact = async () => {
    if (!selectedWallet || isSavingContact) return;
    const trimmedLine = contactLineIdInput.trim();
    if (trimmedLine && !isValidLinePushUserId(trimmedLine)) {
      onNotify('LINE User ID ต้องมาจาก Messaging API (ขึ้นต้นด้วย U และยาว 33 ตัวอักษร)', 'warning');
      return;
    }
    setIsSavingContact(true);
    try {
      await updateWalletContact({
        walletId: selectedWallet.walletId,
        ownerEmail: contactEmailInput.trim(),
        ownerLineUserId: trimmedLine,
        notifyPreference: contactNotifyPref,
      });
      await refreshData();
      onNotify('บันทึกช่องทางและรูปแบบการแจ้งเตือนของบัตรนี้แล้ว', 'success');
    } catch (err: any) {
      onNotify(err?.message || 'บันทึกช่องทางแจ้งเตือนไม่สำเร็จ', 'error');
    } finally {
      setIsSavingContact(false);
    }
  };

  const handleSendStatementEmail = async () => {
    if (!selectedTicket || isSendingStatement) return;
    const email = (contactEmailInput || selectedTicket.email || '').trim();
    if (!email) {
      onNotify('กรุณากรอกอีเมลผู้รับก่อนส่งรายงานสรุป', 'warning');
      return;
    }
    setIsSendingStatement(true);
    try {
      const res = await sendTicketStatementEmail({
        ticketId: selectedTicket.id,
        userName: selectedTicket.userName,
        tableId: selectedTicket.tableId,
        recipientEmail: email,
        entries: ticketReport.entries,
        config: localConfig,
      });
      onNotify(res.message, res.ok ? 'success' : 'error');
    } finally {
      setIsSendingStatement(false);
    }
  };

  const handleExportTicketReportCsv = () => {
    if (!selectedTicket) return;
    const headers = ['txId', 'time', 'type', 'seatId', 'walletId', 'amount', 'balanceBefore', 'balanceAfter', 'boothName', 'referenceNote', 'staffEmail'];
    const esc = (v: any) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = ticketReport.entries.map((e) =>
      [e.txId, formatTimestamp(e.createdAt), TX_TYPE_META[e.type]?.label || e.type, e.seatId, e.walletId, e.amount, e.balanceBefore, e.balanceAfter, e.boothName, e.referenceNote, e.staffEmail]
        .map(esc)
        .join(','),
    );
    const csv = '\uFEFF' + [headers.join(','), ...rows].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ticket-wallet-report-${selectedTicket.id}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleEnsureWallet = async () => {
    if (!selectedTicket) return;
    setActionBusy(true);
    try {
      const w = await ensureWallet({
        ticket: selectedTicket,
        seatId: selectedSeatId,
        ownerEmail: contactEmailInput.trim() || selectedTicket.email || '',
        ownerLineUserId: contactLineIdInput.trim(),
        notifyPreference: contactNotifyPref,
      });
      setWallets((prev) => {
        const filtered = prev.filter((x) => x.walletId !== w.walletId);
        return [w, ...filtered];
      });
      onNotify(`เปิดกระเป๋าเงินสำหรับ ${selectedTicket.userName} (ที่นั่ง ${selectedSeatId}) สำเร็จ`, 'success');
    } catch (err: any) {
      onNotify(err?.message || 'ไม่สามารถเปิดกระเป๋าเงินได้', 'error');
    } finally {
      setActionBusy(false);
    }
  };

  const handleTopUp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedTicket || actionBusy) return;
    setActionBusy(true);
    try {
      const maxTopUp = Number(localConfig?.walletMaxTopUpPerTx) || DEFAULT_MAX_TOPUP_PER_TX;
      const result = await topUpWallet({
        txId: topUpDraftTxId,
        ticket: selectedTicket,
        seatId: selectedSeatId,
        amount: topUpAmount,
        paymentMethod: topUpMethod,
        referenceNote: topUpNote,
        maxTopUpPerTx: maxTopUp,
        ownerEmail: contactEmailInput.trim() || selectedTicket.email || '',
        ownerLineUserId: contactLineIdInput.trim(),
        notifyPreference: contactNotifyPref,
      });
      setTopUpNote('');
      setTopUpDraftTxId(generateTxId('topup'));
      await refreshData();
      onNotify(
        result.deduplicated
          ? 'รายการนี้ถูกบันทึกแล้ว (ป้องกันการเติมเงินซ้ำ)'
          : `เติมเงินสำเร็จ คงเหลือล่าสุด ${formatTHB(result.wallet.balance)}`,
        'success',
      );
      if (!result.deduplicated) {
        await notifyAfterTx(result.transaction, result.wallet);
      }
    } catch (err: any) {
      onNotify(err?.message || 'เติมเงินไม่สำเร็จ กรุณาตรวจสอบสิทธิ์แอดมินและยอดเงิน', 'error');
    } finally {
      setActionBusy(false);
    }
  };

  const handleRefund = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedWallet || actionBusy) return;
    const amt = Number(refundAmount);
    if (!Number.isFinite(amt) || amt <= 0) {
      onNotify('กรุณาระบุจำนวนเงินคืนที่มากกว่า 0 บาท', 'warning');
      return;
    }
    setConfirmModal({
      title: 'ยืนยันการคืนเงิน (Refund)',
      message: `ต้องการคืนเงินจำนวน ${formatTHB(amt)} ให้คุณ ${selectedWallet.userName} (โต๊ะ ${selectedWallet.tableId} ที่นั่ง ${selectedWallet.seatId}) ใช่หรือไม่?`,
      confirmLabel: 'ยืนยันคืนเงิน',
      danger: true,
      onConfirm: async () => {
        setActionBusy(true);
        try {
          const result = await refundWallet({
            txId: refundDraftTxId,
            walletId: selectedWallet.walletId,
            amount: amt,
            paymentMethod: refundMethod,
            referenceNote: refundNote,
          });
          setRefundAmount('');
          setRefundNote('');
          setRefundDraftTxId(generateTxId('refund'));
          await refreshData();
          onNotify(`คืนเงินสำเร็จ คงเหลือ ${formatTHB(result.wallet.balance)}`, 'success');
          await notifyAfterTx(result.transaction, result.wallet);
        } catch (err: any) {
          onNotify(err?.message || 'คืนเงินไม่สำเร็จ', 'error');
        } finally {
          setActionBusy(false);
        }
      },
    });
  };

  const handleToggleFreeze = () => {
    if (!selectedWallet) return;
    const nextStatus = selectedWallet.status === 'frozen' ? 'active' : 'frozen';
    setConfirmModal({
      title: nextStatus === 'frozen' ? 'อายัดกระเป๋าเงินชั่วคราว' : 'ปลดอายัดกระเป๋าเงิน',
      message:
        nextStatus === 'frozen'
          ? `อายัดกระเป๋าของคุณ ${selectedWallet.userName} เพื่อป้องกันการสแกนใช้จ่ายชั่วคราวใช่หรือไม่?`
          : `ปลดอายัดกระเป๋าของคุณ ${selectedWallet.userName} เพื่อกลับมาใช้งานได้ตามปกติใช่หรือไม่?`,
      confirmLabel: nextStatus === 'frozen' ? 'อายัดบัตรทันที' : 'ปลดอายัด',
      danger: nextStatus === 'frozen',
      onConfirm: async () => {
        setActionBusy(true);
        try {
          const res = await updateWalletStatus({
            txId: generateTxId(nextStatus === 'frozen' ? 'freeze' : 'unfreeze'),
            walletId: selectedWallet.walletId,
            status: nextStatus,
          });
          await refreshData();
          onNotify(
            nextStatus === 'frozen' ? 'อายัดกระเป๋าเงินเรียบร้อยแล้ว' : 'ปลดอายัดกระเป๋าเงินเรียบร้อยแล้ว',
            'success',
          );
          await notifyAfterTx(res.transaction, res.wallet);
        } catch (err: any) {
          onNotify(err?.message || 'ไม่สามารถเปลี่ยนสถานะกระเป๋าเงินได้', 'error');
        } finally {
          setActionBusy(false);
        }
      },
    });
  };

  const handleRotateCode = () => {
    if (!selectedWallet) return;
    setConfirmModal({
      title: 'ออกรหัส Wallet QR ใหม่ (ยกเลิก QR เดิม)',
      message: `ระบบจะสร้างรหัสความปลอดภัยใหม่ให้คุณ ${selectedWallet.userName} ทันที บัตร Wallet QR เดิมที่อาจถูกถ่ายภาพหรือทำหายจะไม่สามารถใช้สแกนจ่ายได้อีก`,
      confirmLabel: 'ออกรหัส QR ใหม่',
      danger: true,
      onConfirm: async () => {
        setActionBusy(true);
        try {
          const res = await rotateWalletCode({
            txId: generateTxId('rotate'),
            walletId: selectedWallet.walletId,
          });
          await refreshData();
          await openWalletQrCard(res.wallet);
          onNotify('ออกรหัส Wallet QR ใหม่สำเร็จ (QR เดิมถูกยกเลิกแล้ว)', 'success');
          await notifyAfterTx(res.transaction, res.wallet);
        } catch (err: any) {
          onNotify(err?.message || 'ไม่สามารถออกรหัส QR ใหม่ได้', 'error');
        } finally {
          setActionBusy(false);
        }
      },
    });
  };

  const handleSavePin = async (newPin: string | null) => {
    if (!selectedWallet || actionBusy) return;
    if (newPin !== null && !/^\d{4,6}$/.test(newPin)) {
      onNotify('รหัส PIN ต้องเป็นตัวเลข 4-6 หลักเท่านั้น', 'warning');
      return;
    }
    setActionBusy(true);
    try {
      const res = await setWalletPin({
        txId: generateTxId('pin'),
        walletId: selectedWallet.walletId,
        pin: newPin,
      });
      setPinInput('');
      setShowPinForm(false);
      await refreshData();
      onNotify(
        newPin ? 'ตั้งค่ารหัส PIN แบบเข้ารหัส (Salted SHA-256) สำเร็จ' : 'ปิดใช้งานรหัส PIN แล้ว',
        'success',
      );
      await notifyAfterTx(res.transaction, res.wallet);
    } catch (err: any) {
      onNotify(err?.message || 'ไม่สามารถบันทึก PIN ได้', 'error');
    } finally {
      setActionBusy(false);
    }
  };

  const openWalletQrCard = async (wallet: WalletAccount) => {
    try {
      const payload = buildWalletQrPayload(wallet);
      const qrDataUrl = await QRCode.toDataURL(payload, {
        width: 320,
        margin: 2,
        errorCorrectionLevel: 'M',
      });

      const canvas = document.createElement('canvas');
      canvas.width = 480;
      canvas.height = 600;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        setQrModalData({ wallet, cardDataUrl: qrDataUrl });
        return;
      }

      const brandColor = localConfig?.themeColor || '#e11d48';
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      ctx.fillStyle = brandColor;
      ctx.fillRect(0, 0, canvas.width, 108);

      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.font = 'bold 24px sans-serif';
      ctx.fillText(localConfig?.eventName || 'Cashless Event Pass', 240, 48);
      ctx.font = 'bold 16px sans-serif';
      ctx.fillText('บัตรเงินสด Cashless Wallet (v2)', 240, 82);

      const qrImg = new Image();
      qrImg.onload = () => {
        ctx.fillStyle = '#f8fafc';
        ctx.fillRect(72, 134, 336, 336);
        ctx.strokeStyle = '#e2e8f0';
        ctx.lineWidth = 2;
        ctx.strokeRect(72, 134, 336, 336);
        ctx.drawImage(qrImg, 90, 152, 300, 300);

        ctx.fillStyle = '#0f172a';
        ctx.font = 'bold 22px sans-serif';
        ctx.fillText(wallet.userName || 'ผู้ร่วมงาน', 240, 506);

        ctx.fillStyle = '#475569';
        ctx.font = 'bold 17px sans-serif';
        ctx.fillText(`โต๊ะ ${wallet.tableId} • ที่นั่ง ${wallet.seatId}`, 240, 538);

        ctx.fillStyle = '#94a3b8';
        ctx.font = '12px monospace';
        ctx.fillText(`ID: ${wallet.walletId} • ไม่มีข้อมูลยอดเงิน/PIN ใน QR`, 240, 572);

        setQrModalData({ wallet, cardDataUrl: canvas.toDataURL('image/png') });
      };
      qrImg.src = qrDataUrl;
    } catch (err: any) {
      onNotify(err?.message || 'สร้างรูป Wallet QR ไม่สำเร็จ', 'error');
    }
  };

  const handleDownloadQrCard = () => {
    if (!qrModalData) return;
    const link = document.createElement('a');
    link.href = qrModalData.cardDataUrl;
    link.download = `wallet-qr-${qrModalData.wallet.walletId}.png`;
    link.click();
  };

  const handleSaveSettings = async () => {
    const maxPay = Number(maxPaymentInput);
    const maxTop = Number(maxTopUpInput);
    const reqPin = Number(requirePinOverInput);
    const minNotify = Number(notifyMinAmountInput);
    if (!Number.isFinite(maxPay) || maxPay <= 0 || maxPay > 100000) {
      onNotify('วงเงินจ่ายต่อรายการต้องอยู่ระหว่าง 1 - 100,000 บาท', 'warning');
      return;
    }
    if (!Number.isFinite(maxTop) || maxTop <= 0 || maxTop > 500000) {
      onNotify('วงเงินเติมต่อรายการต้องอยู่ระหว่าง 1 - 500,000 บาท', 'warning');
      return;
    }
    if (!Number.isFinite(reqPin) || reqPin < 0) {
      onNotify('เกณฑ์แจ้งเตือน PIN ต้องเป็นตัวเลข 0 ขึ้นไป', 'warning');
      return;
    }
    if (!Number.isFinite(minNotify) || minNotify < 0 || minNotify > 100000) {
      onNotify('ยอดซื้อขั้นต่ำสำหรับแจ้งเตือนต้องอยู่ระหว่าง 0 - 100,000 บาท', 'warning');
      return;
    }
    setIsSavingSettings(true);
    try {
      await onSaveWalletSettings({
        walletMaxPaymentPerTx: Math.round(maxPay),
        walletMaxTopUpPerTx: Math.round(maxTop),
        walletRequirePinOverAmount: Math.round(reqPin),
        walletNotifyEmailEnabled: notifyEmailEnabled,
        walletNotifyLineEnabled: notifyLineEnabled,
        walletNotifyMode: notifyMode,
        walletNotifyMinAmount: Math.round(minNotify),
      });
      onNotify('บันทึกตั้งค่าความปลอดภัยและโหมดการแจ้งเตือนเรียบร้อยแล้ว', 'success');
    } catch (err: any) {
      onNotify(err?.message || 'บันทึกการตั้งค่าไม่สำเร็จ', 'error');
    } finally {
      setIsSavingSettings(false);
    }
  };

  const fallbackEmailByTicketId = useMemo(() => {
    const map: Record<string, string> = {};
    (tickets || []).forEach((t) => {
      if (t?.id && t.email) {
        map[t.id] = t.email.trim();
      }
    });
    return map;
  }, [tickets]);

  const handleLoadBulkReports = async () => {
    setIsLoadingBulkReports(true);
    try {
      const list = await listTicketWalletReports(500);
      setBulkReports(list);
      setBulkLoadedOnce(true);
      // Pre-select reports that have at least one valid reachable contact
      const initialSelected = new Set<string>();
      list.forEach((r) => {
        const email = (r.ownerEmail || fallbackEmailByTicketId[r.ticketId] || '').trim();
        const line = (r.ownerLineUserId || '').trim();
        if (isValidEmail(email) || isValidLinePushUserId(line)) {
          initialSelected.add(r.ticketId);
        }
      });
      setBulkSelectedIds(initialSelected);
      onNotify(`โหลดรายชื่อบัตรที่มีความเคลื่อนไหวแล้ว ${list.length} บัตร`, 'info');
    } catch (err: any) {
      onNotify(err?.message || 'ไม่สามารถดึงรายชื่อรายงานบัตรได้', 'error');
    } finally {
      setIsLoadingBulkReports(false);
    }
  };

  const filteredBulkReports = useMemo(() => {
    const q = bulkSearch.trim().toLowerCase();
    if (!q) return bulkReports;
    return bulkReports.filter((r) => {
      const email = r.ownerEmail || fallbackEmailByTicketId[r.ticketId] || '';
      return `${r.ticketId} ${r.userName} ${r.tableId} ${email}`.toLowerCase().includes(q);
    });
  }, [bulkReports, bulkSearch, fallbackEmailByTicketId]);

  const bulkStats = useMemo(() => {
    let validEmails = 0;
    let validLines = 0;
    bulkReports.forEach((r) => {
      const email = (r.ownerEmail || fallbackEmailByTicketId[r.ticketId] || '').trim();
      if (isValidEmail(email)) validEmails += 1;
      if (isValidLinePushUserId(r.ownerLineUserId)) validLines += 1;
    });
    return {
      total: bulkReports.length,
      validEmails,
      validLines,
      selected: bulkSelectedIds.size,
    };
  }, [bulkReports, fallbackEmailByTicketId, bulkSelectedIds]);

  const handleToggleBulkSelect = (ticketId: string) => {
    setBulkSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(ticketId)) next.delete(ticketId);
      else next.add(ticketId);
      return next;
    });
  };

  const handleStartBulkSummary = () => {
    if (!bulkSendEmail && !bulkSendLine) {
      onNotify('กรุณาเลือกช่องทางส่งอย่างน้อย 1 ช่องทาง (อีเมล หรือ LINE Push)', 'warning');
      return;
    }
    const targets = bulkReports.filter((r) => bulkSelectedIds.has(r.ticketId));
    if (targets.length === 0) {
      onNotify('กรุณาเลือกบัตรอย่างน้อย 1 รายการเพื่อส่งสรุปท้ายงาน', 'warning');
      return;
    }
    const channelLabel = [bulkSendEmail ? 'อีเมล' : '', bulkSendLine ? 'LINE Push' : ''].filter(Boolean).join(' และ ');
    setConfirmModal({
      title: 'ยืนยันส่งสรุปยอดรวมท้ายงานแบบชุด',
      message: `ระบบจะส่งรายงานสรุปการใช้จ่าย Cashless ทาง${channelLabel} ให้เจ้าของบัตรที่เลือกจำนวน ${targets.length} บัตร (มีการบันทึกประวัติการส่งในแต่ละบัตรครบถ้วน)`,
      confirmLabel: `เริ่มส่ง ${targets.length} บัตร`,
      onConfirm: async () => {
        setIsBulkSending(true);
        bulkCancelRef.current = false;
        setBulkResults([]);
        setBulkProgress({
          done: 0,
          total: targets.length,
          sentEmail: 0,
          sentLine: 0,
          failed: 0,
          skipped: 0,
        });
        try {
          const outcome = await sendBulkEventSummaries({
            summaries: targets,
            fallbackEmailByTicketId,
            loadEntries: async (ticketId) => {
              const report = await getTicketWalletReport(ticketId);
              return report.entries;
            },
            sendEmail: bulkSendEmail,
            sendLine: bulkSendLine,
            config: localConfig,
            shouldCancel: () => bulkCancelRef.current,
            onProgress: (p) => {
              setBulkProgress({
                done: p.done,
                total: p.total,
                sentEmail: p.sentEmail,
                sentLine: p.sentLine,
                failed: p.failed,
                skipped: p.skipped,
              });
              setBulkResults((prev) => [p.lastItem, ...prev].slice(0, 50));
            },
          });
          setBulkProgress((prev) => (prev ? { ...prev, cancelled: outcome.cancelled } : null));
          onNotify(
            outcome.cancelled
              ? `ยกเลิกการส่งแล้ว (ส่งสำเร็จอีเมล ${outcome.sentEmail} / LINE ${outcome.sentLine})`
              : `ส่งสรุปท้ายงานเสร็จสิ้น! อีเมล ${outcome.sentEmail} • LINE ${outcome.sentLine} • ข้าม ${outcome.skipped} • ไม่สำเร็จ ${outcome.failed}`,
            outcome.failed > 0 ? 'warning' : 'success',
          );
          if (selectedTicket) {
            await refreshTicketReport(selectedTicket.id);
          }
        } catch (err: any) {
          onNotify(err?.message || 'เกิดข้อผิดพลาดระหว่างส่งสรุปท้ายงาน', 'error');
        } finally {
          setIsBulkSending(false);
        }
      },
    });
  };

  const filteredTransactions = useMemo(() => {
    const q = ledgerSearch.trim().toLowerCase();
    return transactions.filter((tx) => {
      if (ledgerTypeFilter !== 'all' && tx.type !== ledgerTypeFilter) return false;
      if (!q) return true;
      const hay = `${tx.userName} ${tx.walletId} ${tx.boothName} ${tx.referenceNote} ${tx.txId} ${tx.staffEmail}`.toLowerCase();
      return hay.includes(q);
    });
  }, [transactions, ledgerTypeFilter, ledgerSearch]);

  const handleExportCsv = () => {
    const headers = [
      'txId',
      'time',
      'type',
      'walletId',
      'userName',
      'seatId',
      'amount',
      'balanceBefore',
      'balanceAfter',
      'boothName',
      'paymentMethod',
      'referenceNote',
      'staffEmail',
    ];
    const escapeCell = (val: any) => `"${String(val ?? '').replace(/"/g, '""')}"`;
    const rows = filteredTransactions.map((tx) =>
      [
        tx.txId,
        formatTimestamp(tx.createdAt),
        TX_TYPE_META[tx.type]?.label || tx.type,
        tx.walletId,
        tx.userName,
        tx.seatId,
        tx.amount,
        tx.balanceBefore,
        tx.balanceAfter,
        tx.boothName,
        tx.paymentMethod,
        tx.referenceNote,
        tx.staffEmail,
      ]
        .map(escapeCell)
        .join(','),
    );
    const csv = '\uFEFF' + [headers.join(','), ...rows].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `cashless-ledger-${new Date().toISOString().slice(0, 10)}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-6 animate-in fade-in slide-in-from-bottom-2">
      {/* Header */}
      <div className="bg-white rounded-3xl p-6 shadow-sm border border-slate-100 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="flex items-start gap-3">
          <div className="w-12 h-12 rounded-2xl bg-primary/10 text-primary flex items-center justify-center shrink-0">
            <Wallet className="w-6 h-6" />
          </div>
          <div>
            <h2 className="text-xl font-black text-slate-800 flex items-center gap-2 flex-wrap">
              ระบบกระเป๋าเงิน Cashless & Top-Up
              <span className="text-[11px] font-bold px-2.5 py-0.5 rounded-lg bg-emerald-50 text-emerald-700 border border-emerald-200 inline-flex items-center gap-1">
                <ShieldCheck className="w-3.5 h-3.5" />
                Atomic Ledger
              </span>
            </h2>
            <p className="text-xs text-slate-500 mt-1 max-w-2xl">
              เติมเงินเข้าบัตรรายบุคคลเพื่อใช้สแกนจ่ายที่บูธกิจกรรม แยกเก็บยอดเงินออกจากข้อมูลบัตรสาธารณะ
              รองรับรหัส Wallet QR v2 แบบสุ่ม (เปลี่ยนรหัสยกเลิก QR เก่าได้), PIN เข้ารหัส Salted SHA-256 และป้องกันการหักเงินซ้ำ
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={refreshData}
          disabled={isLoadingData}
          className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-slate-900 text-white text-xs font-bold hover:bg-slate-800 disabled:opacity-60 transition cursor-pointer shrink-0"
        >
          <RefreshCw className={`w-4 h-4 ${isLoadingData ? 'animate-spin' : ''}`} />
          รีเฟรชยอดล่าสุด
        </button>
      </div>

      {loadError && (
        <div className="bg-red-50 border border-red-200 text-red-700 rounded-2xl p-4 text-xs flex items-start gap-2.5">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <div>
            <p className="font-bold">ไม่สามารถดึงข้อมูลกระเป๋าเงินได้</p>
            <p className="mt-0.5">{loadError}</p>
          </div>
        </div>
      )}

      {/* KPI Summary Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white rounded-2xl p-5 border border-slate-100 shadow-sm">
          <p className="text-[11px] font-bold text-slate-400">ยอดเงินคงเหลือหมุนเวียน</p>
          <p className="text-2xl font-black font-mono text-slate-800 mt-1">{formatTHB(stats.totalBalance)}</p>
          <p className="text-[11px] text-slate-500 mt-1">
            กระเป๋าทั้งหมด {stats.count} ใบ {stats.frozenCount > 0 ? `• อายัด ${stats.frozenCount} ใบ` : ''}
          </p>
        </div>
        <div className="bg-white rounded-2xl p-5 border border-emerald-100 shadow-sm">
          <p className="text-[11px] font-bold text-emerald-600 flex items-center gap-1">
            <ArrowDownLeft className="w-3.5 h-3.5" /> ยอดเติมเงินสะสม
          </p>
          <p className="text-2xl font-black font-mono text-emerald-700 mt-1">{formatTHB(stats.totalToppedUp)}</p>
          <p className="text-[11px] text-slate-500 mt-1">บันทึกจากจุดเติมเงินแอดมิน</p>
        </div>
        <div className="bg-white rounded-2xl p-5 border border-rose-100 shadow-sm">
          <p className="text-[11px] font-bold text-rose-600 flex items-center gap-1">
            <ArrowUpRight className="w-3.5 h-3.5" /> ยอดสแกนจ่ายที่บูธ
          </p>
          <p className="text-2xl font-black font-mono text-rose-700 mt-1">{formatTHB(stats.totalSpent)}</p>
          <p className="text-[11px] text-slate-500 mt-1">ตัดยอดแบบ Atomic ผ่านสตาฟ</p>
        </div>
        <div className="bg-white rounded-2xl p-5 border border-amber-100 shadow-sm">
          <p className="text-[11px] font-bold text-amber-600 flex items-center gap-1">
            <RotateCcw className="w-3.5 h-3.5" /> ยอดคืนเงินสะสม
          </p>
          <p className="text-2xl font-black font-mono text-amber-700 mt-1">{formatTHB(stats.totalRefunded)}</p>
          <p className="text-[11px] text-slate-500 mt-1">คืนเงินคงเหลือกลับผู้ร่วมงาน</p>
        </div>
      </div>

      {/* Main Workspace: Left Ticket Search / Right Wallet Action Desk */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6">
        {/* Ticket Search List */}
        <div className="xl:col-span-5 bg-white rounded-3xl p-5 border border-slate-100 shadow-sm flex flex-col gap-4">
          <div className="flex items-center justify-between">
            <h3 className="font-bold text-slate-800 text-sm">1. เลือกบัตรรายบุคคล (ผู้ลงทะเบียน)</h3>
            <span className="text-[11px] font-semibold text-slate-400">{filteredTickets.length} รายการ</span>
          </div>

          <div className="relative">
            <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={ticketSearch}
              onChange={(e) => setTicketSearch(e.target.value)}
              placeholder="ค้นหาชื่อ, โต๊ะ, เบอร์โทร หรือรหัสบัตร..."
              className="w-full pl-10 pr-4 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-xs font-medium text-slate-800 focus:outline-none focus:ring-2 focus:ring-primary/30"
            />
          </div>

          <div className="space-y-2 max-h-[480px] overflow-y-auto pr-1">
            {filteredTickets.length === 0 ? (
              <p className="text-xs text-slate-400 text-center py-10">ไม่พบบัตรที่ตรงกับการค้นหา</p>
            ) : (
              filteredTickets.map((ticket) => {
                const isSelected = ticket.id === selectedTicketId;
                const seats = ticket.seatIds || [];
                const totalTicketBalance = seats.reduce((sum, sId) => {
                  try {
                    const wid = buildWalletId(ticket.id, sId);
                    return sum + (walletById.get(wid)?.balance || 0);
                  } catch {
                    return sum;
                  }
                }, 0);

                return (
                  <button
                    key={ticket.id}
                    type="button"
                    onClick={() => handleSelectTicket(ticket)}
                    className={`w-full text-left p-3.5 rounded-2xl border transition cursor-pointer ${
                      isSelected
                        ? 'bg-primary/5 border-primary shadow-sm'
                        : 'bg-slate-50/70 border-slate-100 hover:bg-slate-100/80'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <p className="font-bold text-slate-800 text-xs truncate">{ticket.userName}</p>
                      {totalTicketBalance > 0 && (
                        <span className="font-mono font-bold text-[11px] text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-md shrink-0">
                          {formatTHB(totalTicketBalance)}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center justify-between gap-2 mt-1 text-[11px] text-slate-500">
                      <span>
                        โต๊ะ {ticket.tableId} • ที่นั่ง [{seats.join(', ')}]
                      </span>
                      <span className="font-mono text-[10px] text-slate-400">
                        {ticket.id.slice(0, 10)}...
                      </span>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>

        {/* Selected Wallet Management Panel */}
        <div className="xl:col-span-7 bg-white rounded-3xl p-6 border border-slate-100 shadow-sm space-y-5">
          {!selectedTicket ? (
            <div className="py-16 text-center text-slate-400 space-y-2">
              <Wallet className="w-10 h-10 mx-auto opacity-30" />
              <p className="text-sm font-bold text-slate-500">เลือกบัตรผู้ร่วมงานด้านซ้ายเพื่อเปิดกระเป๋าหรือเติมเงิน</p>
              <p className="text-xs">1 ที่นั่ง (1 QR รายบุคคล) จะผูกกับ 1 กระเป๋าเงินแยกเฉพาะ เพื่อความปลอดภัยสูงสุด</p>
            </div>
          ) : (
            <>
              {/* Attendee & Seat Selector */}
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-slate-100">
                <div>
                  <p className="text-xs font-bold text-slate-400">2. จัดการกระเป๋าเงินรายที่นั่ง</p>
                  <h3 className="text-lg font-black text-slate-800 mt-0.5">{selectedTicket.userName}</h3>
                  <p className="text-xs text-slate-500">
                    โต๊ะ {selectedTicket.tableId} • บัตร {selectedTicket.id}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {(selectedTicket.seatIds || [1]).map((seatId) => {
                    const isSeatActive = selectedSeatId === seatId;
                    let seatBal = 0;
                    try {
                      seatBal = walletById.get(buildWalletId(selectedTicket.id, seatId))?.balance || 0;
                    } catch {}
                    return (
                      <button
                        key={seatId}
                        type="button"
                        onClick={() => {
                          setSelectedSeatId(seatId);
                          setTopUpDraftTxId(generateTxId('topup'));
                          setRefundDraftTxId(generateTxId('refund'));
                          setShowPinForm(false);
                          setPinInput('');
                        }}
                        className={`px-3 py-1.5 rounded-xl text-xs font-bold border transition cursor-pointer ${
                          isSeatActive
                            ? 'bg-primary text-white border-primary shadow-sm'
                            : 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100'
                        }`}
                      >
                        ที่นั่ง {seatId} {seatBal > 0 ? `(฿${seatBal.toLocaleString()})` : ''}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Wallet Balance Banner */}
              <div className="rounded-2xl bg-slate-900 text-white p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-[11px] font-bold text-slate-300">ยอดเงินคงเหลือ (ที่นั่ง {selectedSeatId})</span>
                    {selectedWallet ? (
                      <span
                        className={`text-[10px] font-bold px-2 py-0.5 rounded-md border ${
                          selectedWallet.status === 'active'
                            ? 'bg-emerald-500/20 text-emerald-300 border-emerald-400/30'
                            : 'bg-red-500/20 text-red-200 border-red-400/30'
                        }`}
                      >
                        {selectedWallet.status === 'active'
                          ? 'ใช้งานได้ (Active)'
                          : selectedWallet.status === 'frozen'
                            ? 'อายัดชั่วคราว (Frozen)'
                            : 'ปิดใช้งาน'}
                      </span>
                    ) : (
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-slate-700 text-slate-200">
                        ยังไม่เปิดกระเป๋า
                      </span>
                    )}
                    {selectedWallet?.pinEnabled && (
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-indigo-500/20 text-indigo-200 border border-indigo-400/30 inline-flex items-center gap-1">
                        <KeyRound className="w-3 h-3" /> PIN ป้องกันเปิดอยู่
                      </span>
                    )}
                  </div>
                  <p className="text-3xl font-black font-mono mt-1.5">
                    {formatTHB(selectedWallet?.balance || 0)}
                  </p>
                  {selectedWallet && (
                    <p className="text-[11px] text-slate-400 mt-1 font-mono">
                      เติม {formatTHB(selectedWallet.totalToppedUp)} • จ่าย {formatTHB(selectedWallet.totalSpent)} • คืน{' '}
                      {formatTHB(selectedWallet.totalRefunded)} • v{selectedWallet.version}
                    </p>
                  )}
                </div>

                <div className="flex flex-wrap gap-2">
                  {selectedWallet ? (
                    <button
                      type="button"
                      onClick={() => openWalletQrCard(selectedWallet)}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white text-slate-900 text-xs font-bold hover:bg-slate-100 transition cursor-pointer"
                    >
                      <QrCode className="w-4 h-4" />
                      การ์ด Wallet QR v2
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={actionBusy}
                      onClick={handleEnsureWallet}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-primary text-white text-xs font-bold hover:bg-primary-hover disabled:opacity-60 transition cursor-pointer"
                    >
                      <PlusCircle className="w-4 h-4" />
                      เปิดกระเป๋า (฿0)
                    </button>
                  )}
                </div>
              </div>

              {/* Top-Up Form */}
              <form onSubmit={handleTopUp} className="bg-emerald-50/50 border border-emerald-200/80 rounded-2xl p-4 space-y-3">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <h4 className="font-bold text-emerald-900 text-xs flex items-center gap-1.5">
                    <PlusCircle className="w-4 h-4 text-emerald-600" />
                    เติมเงินเข้ากระเป๋า (Top-Up — เฉพาะแอดมิน)
                  </h4>
                  <span className="font-mono text-[10px] text-emerald-700/80">
                    Key: {topUpDraftTxId.slice(-10)}
                  </span>
                </div>

                <div className="flex flex-wrap gap-1.5">
                  {QUICK_TOPUP_AMOUNTS.map((amt) => (
                    <button
                      key={amt}
                      type="button"
                      onClick={() => setTopUpAmount(String(amt))}
                      className={`px-3 py-1 rounded-lg text-xs font-bold font-mono border transition cursor-pointer ${
                        Number(topUpAmount) === amt
                          ? 'bg-emerald-600 text-white border-emerald-600'
                          : 'bg-white text-emerald-700 border-emerald-200 hover:bg-emerald-100'
                      }`}
                    >
                      +฿{amt.toLocaleString()}
                    </button>
                  ))}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-[10px] font-bold text-emerald-800 mb-1">จำนวนเงิน (บาท) *</label>
                    <input
                      type="number"
                      min="1"
                      step="any"
                      required
                      value={topUpAmount}
                      onChange={(e) => setTopUpAmount(e.target.value)}
                      className="w-full px-3 py-2 bg-white border border-emerald-200 rounded-xl font-mono font-bold text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-400"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-bold text-emerald-800 mb-1">ช่องทางรับเงิน</label>
                    <select
                      value={topUpMethod}
                      onChange={(e) => setTopUpMethod(e.target.value as any)}
                      className="w-full px-3 py-2 bg-white border border-emerald-200 rounded-xl text-xs font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-400"
                    >
                      <option value="cash">เงินสด (Cash)</option>
                      <option value="promptpay">พร้อมเพย์ (PromptPay)</option>
                      <option value="transfer">โอนผ่านธนาคาร</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[10px] font-bold text-emerald-800 mb-1">เลขอ้างอิงสลิป / หมายเหตุ</label>
                    <input
                      type="text"
                      value={topUpNote}
                      onChange={(e) => setTopUpNote(e.target.value)}
                      placeholder="เช่น สลิป 14:20"
                      className="w-full px-3 py-2 bg-white border border-emerald-200 rounded-xl text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-400"
                    />
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={actionBusy}
                  className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-emerald-600 text-white text-xs font-bold hover:bg-emerald-700 disabled:opacity-60 transition cursor-pointer"
                >
                  {actionBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <PlusCircle className="w-4 h-4" />}
                  ยืนยันเติมเงิน ฿{(Number(topUpAmount) || 0).toLocaleString()}
                </button>
              </form>

              {/* Security Actions + Refund (when wallet exists) */}
              {selectedWallet && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {/* Security Controls */}
                  <div className="bg-slate-50 border border-slate-200 rounded-2xl p-4 space-y-3">
                    <h4 className="font-bold text-slate-800 text-xs flex items-center gap-1.5">
                      <ShieldAlert className="w-4 h-4 text-primary" />
                      ความปลอดภัยบัตร & การป้องกันโจรกรรม
                    </h4>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={actionBusy}
                        onClick={handleToggleFreeze}
                        className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold border transition cursor-pointer ${
                          selectedWallet.status === 'frozen'
                            ? 'bg-emerald-600 text-white border-emerald-600 hover:bg-emerald-700'
                            : 'bg-red-50 text-red-700 border-red-200 hover:bg-red-100'
                        }`}
                      >
                        {selectedWallet.status === 'frozen' ? (
                          <>
                            <Unlock className="w-3.5 h-3.5" /> ปลดอายัดบัตร
                          </>
                        ) : (
                          <>
                            <Lock className="w-3.5 h-3.5" /> อายัดบัตรหาย
                          </>
                        )}
                      </button>

                      <button
                        type="button"
                        disabled={actionBusy}
                        onClick={handleRotateCode}
                        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold bg-violet-50 text-violet-700 border border-violet-200 hover:bg-violet-100 transition cursor-pointer"
                      >
                        <RefreshCw className="w-3.5 h-3.5" /> ออก QR ใหม่
                      </button>

                      <button
                        type="button"
                        disabled={actionBusy}
                        onClick={() => setShowPinForm((v) => !v)}
                        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold bg-indigo-50 text-indigo-700 border border-indigo-200 hover:bg-indigo-100 transition cursor-pointer"
                      >
                        <KeyRound className="w-3.5 h-3.5" />
                        {selectedWallet.pinEnabled ? 'เปลี่ยน/ลบ PIN' : 'ตั้งรหัส PIN'}
                      </button>
                    </div>

                    {showPinForm && (
                      <div className="pt-2 border-t border-slate-200 space-y-2">
                        <div className="flex gap-2">
                          <input
                            type="password"
                            inputMode="numeric"
                            maxLength={6}
                            value={pinInput}
                            onChange={(e) => setPinInput(e.target.value.replace(/\D/g, '').slice(0, 6))}
                            placeholder="PIN ตัวเลข 4-6 หลัก"
                            className="flex-1 px-3 py-2 bg-white border border-indigo-200 rounded-xl font-mono text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-400"
                          />
                          <button
                            type="button"
                            disabled={actionBusy}
                            onClick={() => handleSavePin(pinInput)}
                            className="px-3 py-2 rounded-xl bg-indigo-600 text-white text-xs font-bold hover:bg-indigo-700 cursor-pointer"
                          >
                            บันทึก
                          </button>
                        </div>
                        {selectedWallet.pinEnabled && (
                          <button
                            type="button"
                            disabled={actionBusy}
                            onClick={() => handleSavePin(null)}
                            className="text-[11px] font-bold text-red-600 hover:underline cursor-pointer"
                          >
                            ปิดใช้งาน PIN สำหรับบัตรนี้
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Refund Form */}
                  <form onSubmit={handleRefund} className="bg-amber-50/60 border border-amber-200 rounded-2xl p-4 space-y-2.5">
                    <h4 className="font-bold text-amber-900 text-xs flex items-center gap-1.5">
                      <RotateCcw className="w-4 h-4 text-amber-600" />
                      คืนเงินคงเหลือ (Refund)
                    </h4>
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        type="number"
                        min="1"
                        max={selectedWallet.balance || 0}
                        step="any"
                        value={refundAmount}
                        onChange={(e) => setRefundAmount(e.target.value)}
                        placeholder="จำนวนเงินคืน"
                        className="px-3 py-2 bg-white border border-amber-200 rounded-xl font-mono font-bold text-xs text-slate-800"
                      />
                      <select
                        value={refundMethod}
                        onChange={(e) => setRefundMethod(e.target.value as any)}
                        className="px-2 py-2 bg-white border border-amber-200 rounded-xl text-xs font-bold text-slate-800"
                      >
                        <option value="cash">คืนเงินสด</option>
                        <option value="promptpay">โอนพร้อมเพย์</option>
                        <option value="transfer">โอนธนาคาร</option>
                      </select>
                    </div>
                    <input
                      type="text"
                      value={refundNote}
                      onChange={(e) => setRefundNote(e.target.value)}
                      placeholder="เหตุผลการคืนเงิน"
                      className="w-full px-3 py-2 bg-white border border-amber-200 rounded-xl text-xs text-slate-800"
                    />
                    <button
                      type="submit"
                      disabled={actionBusy || selectedWallet.balance <= 0}
                      className="w-full py-2 rounded-xl bg-amber-600 text-white text-xs font-bold hover:bg-amber-700 disabled:opacity-50 transition cursor-pointer"
                    >
                      ดำเนินการคืนเงิน
                    </button>
                  </form>
                </div>
              )}

              {/* Contact & Receipt Notification Settings for this Wallet */}
              <div className="bg-sky-50/60 border border-sky-200 rounded-2xl p-4 space-y-3">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <h4 className="font-bold text-sky-900 text-xs flex items-center gap-1.5">
                    <Mail className="w-4 h-4 text-sky-600" />
                    ช่องทางและรูปแบบการแจ้งเตือนรายบัตร (อีเมล & LINE User ID)
                  </h4>
                  <span className="text-[10px] text-sky-800 bg-white/80 border border-sky-200 px-2 py-0.5 rounded-md font-bold">
                    กำลังใช้: {WALLET_NOTIFY_MODE_LABELS[resolveEffectiveNotifyMode({ notifyPreference: contactNotifyPref }, localConfig)]}
                  </span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-[10px] font-bold text-sky-800 mb-1">อีเมลเจ้าของบัตร</label>
                    <input
                      type="email"
                      value={contactEmailInput}
                      onChange={(e) => setContactEmailInput(e.target.value)}
                      placeholder="name@example.com"
                      className="w-full px-3 py-2 bg-white border border-sky-200 rounded-xl text-xs text-slate-800"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-bold text-sky-800 mb-1">LINE User ID (Messaging API)</label>
                    <input
                      type="text"
                      value={contactLineIdInput}
                      onChange={(e) => setContactLineIdInput(e.target.value)}
                      placeholder="Uxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
                      className="w-full px-3 py-2 bg-white border border-sky-200 rounded-xl font-mono text-[11px] text-slate-800"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-bold text-sky-800 mb-1">ความถี่แจ้งเตือนเฉพาะบัตรนี้</label>
                    <select
                      value={contactNotifyPref}
                      onChange={(e) => setContactNotifyPref(e.target.value as WalletNotifyPreference)}
                      className="w-full px-3 py-2 bg-white border border-sky-200 rounded-xl text-xs font-bold text-slate-800"
                    >
                      <option value="default">{WALLET_NOTIFY_PREF_LABELS.default}</option>
                      <option value="important_only">{WALLET_NOTIFY_PREF_LABELS.important_only}</option>
                      <option value="threshold">{WALLET_NOTIFY_PREF_LABELS.threshold}</option>
                      <option value="digest_only">{WALLET_NOTIFY_PREF_LABELS.digest_only}</option>
                      <option value="all">{WALLET_NOTIFY_PREF_LABELS.all}</option>
                    </select>
                  </div>
                </div>
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <p className="text-[10px] text-sky-700/90 leading-relaxed">
                    หมายเหตุ: รายการด้านความปลอดภัย (อายัด/เปลี่ยน PIN/ออก QR ใหม่) จะส่งแจ้งเตือนทันทีเสมอ และ LINE Push ต้องใช้ <strong>User ID (ขึ้นต้นด้วย U ยาว 33 ตัวอักษร)</strong>
                  </p>
                  {selectedWallet && (
                    <button
                      type="button"
                      disabled={isSavingContact}
                      onClick={handleSaveContact}
                      className="px-4 py-2 rounded-xl bg-sky-600 text-white text-xs font-bold hover:bg-sky-700 disabled:opacity-60 shrink-0 cursor-pointer"
                    >
                      {isSavingContact ? 'กำลังบันทึก...' : 'บันทึกช่องทางแจ้งเตือน'}
                    </button>
                  )}
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      {/* Per-Ticket Financial Statement Report */}
      {selectedTicket && (
        <div className="bg-white rounded-3xl p-6 border border-slate-100 shadow-sm space-y-4">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div>
              <h3 className="font-bold text-slate-800 text-sm flex items-center gap-2">
                <FileText className="w-4 h-4 text-primary" />
                รายงานการเงินแยกตามรหัสบัตรกิจกรรม: <span className="font-mono text-primary">{selectedTicket.id}</span>
              </h3>
              <p className="text-[11px] text-slate-500 mt-0.5">
                เก็บข้อมูลแบบแยกตามบัตรใน <span className="font-mono">ticketWalletReports/{selectedTicket.id}</span> (รวมทุกที่นั่งในบัตรนี้)
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => refreshTicketReport(selectedTicket.id)}
                disabled={isLoadingReport}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-100 text-slate-700 text-xs font-bold hover:bg-slate-200 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isLoadingReport ? 'animate-spin' : ''}`} />
                รีเฟรชรายงาน
              </button>
              <button
                type="button"
                onClick={handleSendStatementEmail}
                disabled={isSendingStatement || ticketReport.entries.length === 0}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-sky-600 text-white text-xs font-bold hover:bg-sky-700 disabled:opacity-50 cursor-pointer"
              >
                {isSendingStatement ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
                ส่งรายงานสรุปทางอีเมล
              </button>
              <button
                type="button"
                onClick={handleExportTicketReportCsv}
                disabled={ticketReport.entries.length === 0}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-50 text-emerald-700 border border-emerald-200 text-xs font-bold hover:bg-emerald-100 disabled:opacity-50 cursor-pointer"
              >
                <FileSpreadsheet className="w-3.5 h-3.5" />
                ส่งออก CSV บัตรนี้
              </button>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="bg-slate-50 rounded-2xl p-3.5 border border-slate-100">
              <p className="text-[10px] font-bold text-slate-400">จำนวนรายการ</p>
              <p className="text-lg font-black font-mono text-slate-800">{ticketReport.summary?.entryCount ?? ticketReport.entries.length}</p>
            </div>
            <div className="bg-emerald-50 rounded-2xl p-3.5 border border-emerald-100">
              <p className="text-[10px] font-bold text-emerald-600">เติมเงินรวม</p>
              <p className="text-lg font-black font-mono text-emerald-700">{formatTHB(ticketReport.summary?.totalToppedUp || 0)}</p>
            </div>
            <div className="bg-rose-50 rounded-2xl p-3.5 border border-rose-100">
              <p className="text-[10px] font-bold text-rose-600">สแกนจ่ายบูธรวม</p>
              <p className="text-lg font-black font-mono text-rose-700">{formatTHB(ticketReport.summary?.totalSpent || 0)}</p>
            </div>
            <div className="bg-amber-50 rounded-2xl p-3.5 border border-amber-100">
              <p className="text-[10px] font-bold text-amber-600">คืนเงินรวม</p>
              <p className="text-lg font-black font-mono text-amber-700">{formatTHB(ticketReport.summary?.totalRefunded || 0)}</p>
            </div>
          </div>

          <div className="overflow-x-auto">
            {ticketReport.entries.length === 0 ? (
              <p className="text-xs text-slate-400 text-center py-6 bg-slate-50 rounded-xl border border-slate-100">
                ยังไม่มีประวัติทางการเงินสำหรับบัตร {selectedTicket.id}
              </p>
            ) : (
              <table className="w-full text-xs text-left min-w-[640px]">
                <thead>
                  <tr className="border-b border-slate-100 text-[11px] font-bold text-slate-400">
                    <th className="py-2 px-3">เวลา</th>
                    <th className="py-2 px-3">ที่นั่ง</th>
                    <th className="py-2 px-3">ประเภท</th>
                    <th className="py-2 px-3">จุดทำรายการ / หมายเหตุ</th>
                    <th className="py-2 px-3 text-right">จำนวน</th>
                    <th className="py-2 px-3 text-right">คงเหลือหลังรายการ</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-50">
                  {ticketReport.entries.map((entry) => {
                    const meta = TX_TYPE_META[entry.type] || { label: entry.type, badgeClass: 'bg-slate-50 text-slate-600 border-slate-200' };
                    const isCredit = entry.type === 'topup';
                    const isDebit = entry.type === 'payment' || entry.type === 'refund';
                    return (
                      <tr key={entry.txId} className="hover:bg-slate-50/70">
                        <td className="py-2 px-3 text-slate-500 whitespace-nowrap">{formatTimestamp(entry.createdAt)}</td>
                        <td className="py-2 px-3 font-mono font-bold text-slate-700">#{entry.seatId}</td>
                        <td className="py-2 px-3 whitespace-nowrap">
                          <span className={`px-2 py-0.5 rounded-md text-[10px] font-bold border ${meta.badgeClass}`}>{meta.label}</span>
                        </td>
                        <td className="py-2 px-3">
                          <p className="font-semibold text-slate-700">{entry.boothName}</p>
                          {entry.referenceNote && <p className="text-[10px] text-slate-400">{entry.referenceNote}</p>}
                        </td>
                        <td className={`py-2 px-3 text-right font-mono font-bold ${isCredit ? 'text-emerald-600' : isDebit ? 'text-rose-600' : 'text-slate-400'}`}>
                          {entry.amount > 0 ? `${isCredit ? '+' : '-'}${formatTHB(entry.amount)}` : '-'}
                        </td>
                        <td className="py-2 px-3 text-right font-mono font-bold text-slate-800">{formatTHB(entry.balanceAfter)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>

          {ticketReport.notifyLogs.length > 0 && (
            <div className="pt-3 border-t border-slate-100 space-y-2">
              <p className="text-[11px] font-bold text-slate-500 flex items-center gap-1.5">
                <MessageSquare className="w-3.5 h-3.5" />
                ประวัติการส่งแจ้งเตือนล่าสุด ({ticketReport.notifyLogs.length})
              </p>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2 max-h-40 overflow-y-auto">
                {ticketReport.notifyLogs.slice(0, 10).map((log) => (
                  <div key={log.logId} className="bg-slate-50 border border-slate-100 rounded-xl px-3 py-2 text-[11px] flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="font-bold text-slate-700">
                        {log.channel === 'email' ? '📧 อีเมล' : '💬 LINE'} → <span className="font-mono font-normal">{log.recipient}</span>
                      </p>
                      <p className="text-[10px] text-slate-500 truncate">{log.detail}</p>
                    </div>
                    <span
                      className={`px-2 py-0.5 rounded-md text-[10px] font-bold shrink-0 ${
                        log.status === 'sent'
                          ? 'bg-emerald-100 text-emerald-700'
                          : log.status === 'failed'
                            ? 'bg-red-100 text-red-700'
                            : 'bg-slate-200 text-slate-600'
                      }`}
                    >
                      {log.status === 'sent' ? 'ส่งแล้ว' : log.status === 'failed' ? 'ไม่สำเร็จ' : 'ข้าม'}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Security Threshold Settings */}
      <div className="bg-white rounded-3xl p-6 border border-slate-100 shadow-sm space-y-4">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <h3 className="font-bold text-slate-800 text-sm flex items-center gap-2">
            <SlidersHorizontal className="w-4 h-4 text-primary" />
            ตั้งค่าเพดานวงเงิน ความปลอดภัย และการแจ้งเตือน Cashless
          </h3>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div>
            <label className="block text-[11px] font-bold text-slate-500 mb-1">วงเงินตัดจ่ายที่บูธสูงสุด / ครั้ง (บาท)</label>
            <input
              type="number"
              min="1"
              value={maxPaymentInput}
              onChange={(e) => setMaxPaymentInput(e.target.value)}
              className="w-full px-3 py-2.5 bg-slate-50 border border-slate-200 rounded-xl font-mono font-bold text-sm text-slate-800"
            />
          </div>
          <div>
            <label className="block text-[11px] font-bold text-slate-500 mb-1">วงเงินเติมสูงสุด / ครั้ง (บาท)</label>
            <input
              type="number"
              min="1"
              value={maxTopUpInput}
              onChange={(e) => setMaxTopUpInput(e.target.value)}
              className="w-full px-3 py-2.5 bg-slate-50 border border-slate-200 rounded-xl font-mono font-bold text-sm text-slate-800"
            />
          </div>
          <div>
            <label className="block text-[11px] font-bold text-slate-500 mb-1">แจ้งเตือนให้ตั้ง PIN เมื่อยอดจ่ายเกิน (บาท)</label>
            <input
              type="number"
              min="0"
              value={requirePinOverInput}
              onChange={(e) => setRequirePinOverInput(e.target.value)}
              className="w-full px-3 py-2.5 bg-slate-50 border border-slate-200 rounded-xl font-mono font-bold text-sm text-slate-800"
            />
          </div>
        </div>
        {/* Anti-Fatigue Smart Receipt Notification Modes */}
        <div className="bg-slate-50 border border-slate-200/80 rounded-2xl p-4 space-y-3">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <h4 className="font-bold text-slate-800 text-xs flex items-center gap-1.5">
              <BellOff className="w-4 h-4 text-primary" />
              โหมดลดการรบกวนการแจ้งเตือนใบเสร็จ (Smart Notification Mode)
            </h4>
            <span className="text-[10px] font-semibold text-slate-500">
              แจ้งเตือนความปลอดภัย (อายัด/PIN/ออก QR ใหม่) ส่งทันทีเสมอ
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
            {([
              {
                value: 'important_only' as WalletNotifyMode,
                title: 'เฉพาะเติมเงิน / คืนเงิน / ความปลอดภัย (แนะนำ)',
                desc: 'งดแจ้งทุกการซื้อเล็กน้อยที่บูธ แต่บันทึกเข้ารายงานประจำบัตรครบทุกรายการ',
              },
              {
                value: 'threshold' as WalletNotifyMode,
                title: 'แจ้งยอดซื้อบูธเฉพาะที่ถึงเกณฑ์ขั้นต่ำ',
                desc: 'ส่งใบเสร็จเฉพาะรายการซื้อที่ถึงยอดที่กำหนด + เติมเงิน/คืนเงิน/ความปลอดภัย',
              },
              {
                value: 'digest_only' as WalletNotifyMode,
                title: 'ไม่แจ้งรายครั้ง (ส่งสรุปรวมท้ายงาน)',
                desc: 'งดส่งใบเสร็จระหว่างงานทั้งหมด แจ้งเฉพาะความปลอดภัย แล้วค่อยกดส่งสรุปชุดท้ายงาน',
              },
              {
                value: 'all' as WalletNotifyMode,
                title: 'แจ้งเตือนทุกรายการแบบเรียลไทม์',
                desc: 'ส่งใบเสร็จทุกครั้งที่มีการเติมเงิน ซื้อสินค้าบูธ หรือคืนเงิน',
              },
            ]).map((opt) => {
              const active = notifyMode === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setNotifyMode(opt.value)}
                  className={`text-left p-3 rounded-xl border transition cursor-pointer ${
                    active
                      ? 'bg-primary/5 border-primary shadow-sm'
                      : 'bg-white border-slate-200 hover:border-slate-300'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <span
                      className={`w-3.5 h-3.5 rounded-full border-2 flex items-center justify-center shrink-0 ${
                        active ? 'border-primary' : 'border-slate-300'
                      }`}
                    >
                      {active && <span className="w-1.5 h-1.5 rounded-full bg-primary" />}
                    </span>
                    <p className={`text-xs font-bold ${active ? 'text-primary' : 'text-slate-800'}`}>
                      {opt.title}
                    </p>
                  </div>
                  <p className="text-[11px] text-slate-500 mt-1 pl-5 leading-relaxed">{opt.desc}</p>
                </button>
              );
            })}
          </div>

          {notifyMode === 'threshold' && (
            <div className="bg-white border border-slate-200 rounded-xl p-3 flex flex-col sm:flex-row sm:items-center gap-3">
              <div className="flex-1">
                <label className="block text-[11px] font-bold text-slate-700 mb-1">
                  ยอดซื้อที่บูธขั้นต่ำที่จะส่งใบเสร็จแจ้งเตือน (บาท)
                </label>
                <input
                  type="number"
                  min="0"
                  step="10"
                  value={notifyMinAmountInput}
                  onChange={(e) => setNotifyMinAmountInput(e.target.value)}
                  className="w-full sm:w-44 px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono font-bold text-sm text-slate-800"
                />
              </div>
              <div className="flex flex-wrap gap-1.5">
                {[100, 300, 500, 1000].map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => setNotifyMinAmountInput(String(preset))}
                    className={`px-2.5 py-1.5 rounded-lg text-[11px] font-bold font-mono border cursor-pointer transition ${
                      Number(notifyMinAmountInput) === preset
                        ? 'bg-primary text-white border-primary'
                        : 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100'
                    }`}
                  >
                    ≥ ฿{preset.toLocaleString()}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="flex flex-col sm:flex-row gap-4 pt-1">
          <label className="flex items-center gap-2 text-xs font-bold text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={notifyEmailEnabled}
              onChange={(e) => setNotifyEmailEnabled(e.target.checked)}
              className="w-4 h-4 rounded accent-primary"
            />
            ส่งใบเสร็จ/แจ้งเตือนอัตโนมัติทางอีเมลเจ้าของบัตร
          </label>
          <label className="flex items-center gap-2 text-xs font-bold text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={notifyLineEnabled}
              onChange={(e) => setNotifyLineEnabled(e.target.checked)}
              className="w-4 h-4 rounded accent-primary"
            />
            ส่งใบเสร็จ/แจ้งเตือนอัตโนมัติทาง LINE Push (เมื่อผูก User ID)
          </label>
        </div>
        <button
          type="button"
          disabled={isSavingSettings}
          onClick={handleSaveSettings}
          className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-primary text-white text-xs font-bold hover:bg-primary-hover disabled:opacity-60 transition cursor-pointer"
        >
          {isSavingSettings ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}
          บันทึกตั้งค่าความปลอดภัย & การแจ้งเตือน
        </button>
      </div>

      {/* Bulk End-of-Event Summary Sender */}
      <div className="bg-white rounded-3xl p-6 border border-slate-100 shadow-sm space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div>
            <h3 className="font-bold text-slate-800 text-sm flex items-center gap-2">
              <Users className="w-4 h-4 text-primary" />
              ส่งสรุปรายงานยอดรวมท้ายงานแบบชุด (Bulk End-of-Event Summary)
            </h3>
            <p className="text-[11px] text-slate-500 mt-0.5">
              เหมาะสำหรับโหมดลดการรบกวน เพื่อรวบรวมยอดเติม/จ่าย/คืนทั้งหมดส่งเป็นอีเมลสรุปหรือข้อความ LINE Push เพียงครั้งเดียวหลังจบงาน
            </p>
          </div>
          <button
            type="button"
            disabled={isLoadingBulkReports || isBulkSending}
            onClick={handleLoadBulkReports}
            className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-xl bg-slate-900 text-white text-xs font-bold hover:bg-slate-800 disabled:opacity-60 cursor-pointer shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoadingBulkReports ? 'animate-spin' : ''}`} />
            {bulkLoadedOnce ? 'รีเฟรชรายชื่อบัตร' : 'ดึงรายชื่อบัตรที่มีรายการ'}
          </button>
        </div>

        {bulkLoadedOnce && (
          <>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div className="bg-slate-50 rounded-2xl p-3 border border-slate-100">
                <p className="text-[10px] font-bold text-slate-400">บัตรที่มีรายการทั้งหมด</p>
                <p className="text-lg font-black font-mono text-slate-800">{bulkStats.total}</p>
              </div>
              <div className="bg-sky-50 rounded-2xl p-3 border border-sky-100">
                <p className="text-[10px] font-bold text-sky-600">มีอีเมลใช้งานได้</p>
                <p className="text-lg font-black font-mono text-sky-700">{bulkStats.validEmails}</p>
              </div>
              <div className="bg-emerald-50 rounded-2xl p-3 border border-emerald-100">
                <p className="text-[10px] font-bold text-emerald-600">ผูก LINE User ID</p>
                <p className="text-lg font-black font-mono text-emerald-700">{bulkStats.validLines}</p>
              </div>
              <div className="bg-primary/5 rounded-2xl p-3 border border-primary/20">
                <p className="text-[10px] font-bold text-primary">เลือกเพื่อส่งสรุป</p>
                <p className="text-lg font-black font-mono text-primary">{bulkStats.selected}</p>
              </div>
            </div>

            <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-4">
                <label className="flex items-center gap-2 text-xs font-bold text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={bulkSendEmail}
                    onChange={(e) => setBulkSendEmail(e.target.checked)}
                    disabled={isBulkSending}
                    className="w-4 h-4 rounded accent-primary"
                  />
                  ส่งทางอีเมล (Statement เต็ม)
                </label>
                <label className="flex items-center gap-2 text-xs font-bold text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={bulkSendLine}
                    onChange={(e) => setBulkSendLine(e.target.checked)}
                    disabled={isBulkSending}
                    className="w-4 h-4 rounded accent-primary"
                  />
                  ส่งทาง LINE Push (สรุปสั้น)
                </label>
              </div>

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={isBulkSending}
                  onClick={() => {
                    const next = new Set<string>();
                    bulkReports.forEach((r) => {
                      const email = (r.ownerEmail || fallbackEmailByTicketId[r.ticketId] || '').trim();
                      if (isValidEmail(email) || isValidLinePushUserId(r.ownerLineUserId)) {
                        next.add(r.ticketId);
                      }
                    });
                    setBulkSelectedIds(next);
                  }}
                  className="px-3 py-1.5 rounded-lg bg-slate-100 text-slate-700 text-[11px] font-bold hover:bg-slate-200 cursor-pointer"
                >
                  เลือกที่มีช่องทางติดต่อ
                </button>
                <button
                  type="button"
                  disabled={isBulkSending}
                  onClick={() => setBulkSelectedIds(new Set())}
                  className="px-3 py-1.5 rounded-lg bg-slate-100 text-slate-600 text-[11px] font-bold hover:bg-slate-200 cursor-pointer"
                >
                  ล้างที่เลือก
                </button>
              </div>
            </div>

            <div className="relative">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={bulkSearch}
                onChange={(e) => setBulkSearch(e.target.value)}
                placeholder="ค้นหาบัตรในรายการส่งสรุป..."
                className="w-full pl-9 pr-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-800"
              />
            </div>

            <div className="max-h-60 overflow-y-auto border border-slate-100 rounded-2xl divide-y divide-slate-50">
              {filteredBulkReports.length === 0 ? (
                <p className="text-xs text-slate-400 text-center py-6">ไม่พบข้อมูลรายงานบัตร</p>
              ) : (
                filteredBulkReports.map((r) => {
                  const email = (r.ownerEmail || fallbackEmailByTicketId[r.ticketId] || '').trim();
                  const hasEmail = isValidEmail(email);
                  const hasLine = isValidLinePushUserId(r.ownerLineUserId);
                  const checked = bulkSelectedIds.has(r.ticketId);
                  return (
                    <label
                      key={r.ticketId}
                      className={`flex items-center justify-between gap-3 px-4 py-2.5 text-xs cursor-pointer transition ${
                        checked ? 'bg-primary/5' : 'hover:bg-slate-50'
                      }`}
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={isBulkSending}
                          onChange={() => handleToggleBulkSelect(r.ticketId)}
                          className="w-4 h-4 rounded accent-primary shrink-0"
                        />
                        <div className="min-w-0">
                          <p className="font-bold text-slate-800 truncate">
                            {r.userName}{' '}
                            <span className="font-mono font-normal text-slate-400 text-[10px]">
                              (โต๊ะ {r.tableId} • {r.ticketId})
                            </span>
                          </p>
                          <p className="text-[10px] text-slate-500 truncate">
                            {hasEmail ? `📧 ${email}` : 'ไม่มีอีเมล'} {hasLine ? ' • 💬 LINE ✓' : ''}
                          </p>
                        </div>
                      </div>
                      <div className="text-right shrink-0 font-mono text-[11px]">
                        <p className="font-bold text-rose-600">จ่าย {formatTHB(r.totalSpent)}</p>
                        <p className="text-[10px] text-slate-400">{r.entryCount} รายการ</p>
                      </div>
                    </label>
                  );
                })
              )}
            </div>

            {bulkProgress && (
              <div className="bg-slate-50 border border-slate-200 rounded-2xl p-4 space-y-2">
                <div className="flex items-center justify-between text-xs font-bold text-slate-700">
                  <span>
                    {bulkProgress.cancelled
                      ? 'ยกเลิกการส่งแล้ว'
                      : isBulkSending
                        ? 'กำลังส่งสรุปยอดรวมท้ายงาน...'
                        : 'ส่งสรุปยอดรวมเสร็จสิ้น'}
                  </span>
                  <span className="font-mono">
                    {bulkProgress.done} / {bulkProgress.total}
                  </span>
                </div>
                <div className="w-full h-2 bg-slate-200 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-primary transition-all duration-300"
                    style={{
                      width: `${bulkProgress.total > 0 ? Math.round((bulkProgress.done / bulkProgress.total) * 100) : 0}%`,
                    }}
                  />
                </div>
                <p className="text-[11px] text-slate-600">
                  อีเมลสำเร็จ: <strong className="text-emerald-700">{bulkProgress.sentEmail}</strong> • LINE สำเร็จ:{' '}
                  <strong className="text-emerald-700">{bulkProgress.sentLine}</strong> • ข้าม:{' '}
                  <strong>{bulkProgress.skipped}</strong> • ไม่สำเร็จ:{' '}
                  <strong className={bulkProgress.failed > 0 ? 'text-red-600' : ''}>{bulkProgress.failed}</strong>
                </p>
                {bulkResults.length > 0 && (
                  <div className="max-h-28 overflow-y-auto pt-1 space-y-1 text-[10px] text-slate-600">
                    {bulkResults.slice(0, 12).map((item) => (
                      <div key={`${item.ticketId}`} className="flex items-center justify-between gap-2">
                        <span className="truncate font-semibold">{item.userName} ({item.ticketId})</span>
                        <span className="font-mono shrink-0">{item.detail}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={isBulkSending || bulkStats.selected === 0}
                onClick={handleStartBulkSummary}
                className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-sky-600 text-white text-xs font-bold hover:bg-sky-700 disabled:opacity-50 transition cursor-pointer"
              >
                {isBulkSending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
                ส่งสรุปท้ายงาน ({bulkStats.selected} บัตร)
              </button>
              {isBulkSending && (
                <button
                  type="button"
                  onClick={() => {
                    bulkCancelRef.current = true;
                  }}
                  className="px-4 py-2.5 rounded-xl bg-red-50 text-red-700 border border-red-200 text-xs font-bold hover:bg-red-100 cursor-pointer"
                >
                  หยุดการส่งชั่วคราว
                </button>
              )}
            </div>
          </>
        )}
      </div>

      {/* Receipt & Tax Profile Settings (Global Exempt Toggle + Per-Booth Profiles) */}
      <TaxReceiptSettingsPanel
        booths={booths}
        localConfig={localConfig}
        onSaveGlobalTaxSettings={async (settings) => {
          await onSaveWalletSettings(settings);
        }}
        onNotify={onNotify}
      />

      {/* Immutable Ledger Table */}
      <div className="bg-white rounded-3xl p-6 border border-slate-100 shadow-sm space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h3 className="font-bold text-slate-800 text-sm flex items-center gap-2">
              <History className="w-4 h-4 text-primary" />
              สมุดบัญชีรายการเงินแบบแก้ไขย้อนหลังไม่ได้ (Immutable Audit Ledger)
            </h3>
            <p className="text-[11px] text-slate-400 mt-0.5">
              ทุกรายการบันทึกเวลาเซิร์ฟเวอร์และบัญชีเจ้าหน้าที่ผู้ทำรายการ ไม่สามารถแก้ไขหรือลบจากหน้าเว็บได้
            </p>
          </div>
          <button
            type="button"
            onClick={handleExportCsv}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-50 text-emerald-700 border border-emerald-200 text-xs font-bold hover:bg-emerald-100 transition cursor-pointer shrink-0"
          >
            <FileSpreadsheet className="w-4 h-4" />
            ส่งออก CSV
          </button>
        </div>

        <div className="flex flex-col sm:flex-row gap-3">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={ledgerSearch}
              onChange={(e) => setLedgerSearch(e.target.value)}
              placeholder="ค้นหาชื่อ, บูธ, txId, อีเมลเจ้าหน้าที่..."
              className="w-full pl-9 pr-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-800"
            />
          </div>
          <select
            value={ledgerTypeFilter}
            onChange={(e) => setLedgerTypeFilter(e.target.value)}
            className="px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-700"
          >
            <option value="all">ทุกประเภทรายการ ({transactions.length})</option>
            <option value="topup">เติมเงิน</option>
            <option value="payment">จ่ายบูธ</option>
            <option value="refund">คืนเงิน</option>
            <option value="freeze">อายัดบัตร</option>
            <option value="unfreeze">ปลดอายัด</option>
            <option value="pin_update">ตั้งค่า PIN</option>
            <option value="code_rotate">ออก QR ใหม่</option>
          </select>
        </div>

        <div className="overflow-x-auto">
          {filteredTransactions.length === 0 ? (
            <p className="text-xs text-slate-400 text-center py-10">ยังไม่มีรายการเดินบัญชี</p>
          ) : (
            <table className="w-full text-xs text-left min-w-[760px]">
              <thead>
                <tr className="border-b border-slate-100 text-[11px] font-bold text-slate-400">
                  <th className="py-2.5 px-3">เวลา</th>
                  <th className="py-2.5 px-3">ประเภท</th>
                  <th className="py-2.5 px-3">ผู้ถือบัตร</th>
                  <th className="py-2.5 px-3">จุดทำรายการ / บูธ</th>
                  <th className="py-2.5 px-3 text-right">จำนวนเงิน</th>
                  <th className="py-2.5 px-3 text-right">คงเหลือหลังรายการ</th>
                  <th className="py-2.5 px-3">ผู้ทำรายการ</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {filteredTransactions.map((tx) => {
                  const meta = TX_TYPE_META[tx.type] || {
                    label: tx.type,
                    badgeClass: 'bg-slate-50 text-slate-600 border-slate-200',
                  };
                  const isCredit = tx.type === 'topup';
                  const isDebit = tx.type === 'payment' || tx.type === 'refund';
                  return (
                    <tr key={tx.txId} className="hover:bg-slate-50/70">
                      <td className="py-2.5 px-3 text-slate-500 whitespace-nowrap">
                        {formatTimestamp(tx.createdAt)}
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <span className={`px-2 py-0.5 rounded-md text-[10px] font-bold border ${meta.badgeClass}`}>
                          {meta.label}
                        </span>
                      </td>
                      <td className="py-2.5 px-3">
                        <p className="font-bold text-slate-800">{tx.userName}</p>
                        <p className="font-mono text-[10px] text-slate-400">ที่นั่ง {tx.seatId} • {tx.walletId.slice(0, 12)}</p>
                      </td>
                      <td className="py-2.5 px-3">
                        <p className="font-semibold text-slate-700">{tx.boothName}</p>
                        {tx.referenceNote && (
                          <p className="text-[10px] text-slate-400 truncate max-w-[180px]">{tx.referenceNote}</p>
                        )}
                      </td>
                      <td
                        className={`py-2.5 px-3 text-right font-mono font-bold whitespace-nowrap ${
                          isCredit ? 'text-emerald-600' : isDebit ? 'text-rose-600' : 'text-slate-400'
                        }`}
                      >
                        {tx.amount > 0 ? `${isCredit ? '+' : '-'}${formatTHB(tx.amount)}` : '-'}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono font-bold text-slate-800 whitespace-nowrap">
                        {formatTHB(tx.balanceAfter)}
                      </td>
                      <td className="py-2.5 px-3 text-[10px] text-slate-500">
                        <p className="truncate max-w-[150px]">{tx.staffEmail || tx.staffUid.slice(0, 8)}</p>
                        <p className="font-mono text-[9px] text-slate-400">{tx.txId.slice(-10)}</p>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {/* Wallet QR v2 Modal */}
      {qrModalData && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl p-6 max-w-sm w-full shadow-2xl space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="font-black text-slate-800 text-sm">บัตร Wallet QR v2 (ปลอดภัย)</h3>
              <button
                type="button"
                onClick={() => setQrModalData(null)}
                className="p-1.5 rounded-full hover:bg-slate-100 text-slate-500 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="rounded-2xl overflow-hidden border border-slate-200 bg-slate-50">
              <img
                src={qrModalData.cardDataUrl}
                alt="Cashless Wallet QR Card"
                className="w-full h-auto block"
              />
            </div>
            <p className="text-[11px] text-slate-500 leading-relaxed">
              QR นี้เก็บเฉพาะรหัสสุ่มตรวจสอบสิทธิ์ (walletCode) เท่านั้น ไม่มียอดเงินหรือรหัส PIN ฝังอยู่
              หากทำหายสามารถกด <strong>ออก QR ใหม่</strong> เพื่อยกเลิกใบเก่าได้ทันที
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={handleDownloadQrCard}
                className="flex-1 inline-flex items-center justify-center gap-2 py-2.5 rounded-xl bg-primary text-white text-xs font-bold hover:bg-primary-hover cursor-pointer"
              >
                <Download className="w-4 h-4" />
                ดาวน์โหลด PNG
              </button>
              <button
                type="button"
                onClick={() => setQrModalData(null)}
                className="px-4 py-2.5 rounded-xl bg-slate-100 text-slate-700 text-xs font-bold hover:bg-slate-200 cursor-pointer"
              >
                ปิด
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirmation Modal */}
      {confirmModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl p-6 max-w-sm w-full shadow-2xl space-y-4">
            <h3 className="font-black text-slate-800 text-base">{confirmModal.title}</h3>
            <p className="text-xs text-slate-600 leading-relaxed">{confirmModal.message}</p>
            <div className="flex gap-2 pt-2">
              <button
                type="button"
                disabled={actionBusy}
                onClick={async () => {
                  const fn = confirmModal.onConfirm;
                  setConfirmModal(null);
                  await fn();
                }}
                className={`flex-1 py-2.5 rounded-xl text-white text-xs font-bold disabled:opacity-60 cursor-pointer ${
                  confirmModal.danger ? 'bg-red-600 hover:bg-red-700' : 'bg-primary hover:bg-primary-hover'
                }`}
              >
                {confirmModal.confirmLabel}
              </button>
              <button
                type="button"
                onClick={() => setConfirmModal(null)}
                className="px-4 py-2.5 rounded-xl bg-slate-100 text-slate-700 text-xs font-bold hover:bg-slate-200 cursor-pointer"
              >
                ยกเลิก
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
