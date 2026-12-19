import {
  doc,
  serverTimestamp,
  setDoc,
} from 'firebase/firestore';
import { auth, db, handleFirestoreError, OperationType } from './firebase';
import {
  TaxProfile,
  TicketWalletReportSummary,
  WalletAccount,
  WalletNotifyChannel,
  WalletNotifyLog,
  WalletNotifyMode,
  WalletNotifyPreference,
  WalletNotifyStatus,
  WalletTransaction,
} from '../types';
import { sendNotification } from '../utils/notify';
import {
  calculateVatBreakdown,
  getBoothProfileId,
  getOrganizerProfileId,
  getTaxProfile,
  resolveDisplayTaxId,
} from './taxProfileService';

export const TICKET_WALLET_REPORTS_COLLECTION = 'ticketWalletReports';

const TX_TYPE_LABELS: Record<WalletTransaction['type'], string> = {
  topup: 'เติมเงินเข้ากระเป๋า (Top-Up)',
  payment: 'สแกนจ่ายที่บูธกิจกรรม',
  refund: 'คืนเงินคงเหลือ (Refund)',
  freeze: 'อายัดกระเป๋าเงินชั่วคราว',
  unfreeze: 'ปลดอายัด/เปลี่ยนสถานะกระเป๋า',
  pin_update: 'อัปเดตการตั้งค่า PIN',
  code_rotate: 'ออกรหัส Wallet QR ใหม่ (ยกเลิก QR เดิม)',
};

const PAYMENT_METHOD_LABELS: Record<WalletTransaction['paymentMethod'], string> = {
  cash: 'เงินสด',
  transfer: 'โอนผ่านธนาคาร',
  promptpay: 'พร้อมเพย์ (PromptPay)',
  wallet: 'กระเป๋าเงิน Cashless',
  system: 'ระบบความปลอดภัย',
};

function escapeHtml(raw: string | number | undefined | null): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatTHB(amount: number): string {
  return `฿${(Number(amount) || 0).toLocaleString('th-TH', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function sanitizeLogId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 120);
}

async function recordNotifyLog(params: {
  ticketId: string;
  walletId: string;
  txId: string;
  channel: WalletNotifyChannel;
  recipient: string;
  status: WalletNotifyStatus;
  detail: string;
}) {
  const user = auth.currentUser;
  if (!user) return;
  const logId = sanitizeLogId(`${params.txId}_${params.channel}_${Date.now()}`);
  const logPath = `${TICKET_WALLET_REPORTS_COLLECTION}/${params.ticketId}/notifyLogs/${logId}`;
  const payload: WalletNotifyLog = {
    logId,
    ticketId: params.ticketId,
    walletId: params.walletId,
    txId: params.txId,
    channel: params.channel,
    recipient: (params.recipient || '-').slice(0, 160),
    status: params.status,
    detail: (params.detail || '').slice(0, 300),
    staffUid: user.uid,
    createdAt: serverTimestamp(),
  };
  try {
    await setDoc(doc(db, TICKET_WALLET_REPORTS_COLLECTION, params.ticketId, 'notifyLogs', logId), payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, logPath);
  }
}

export function isValidEmail(email?: string): boolean {
  if (!email) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

export const WALLET_NOTIFY_MODE_LABELS: Record<WalletNotifyMode, string> = {
  important_only: 'เฉพาะเติม/คืน/ความปลอดภัย (แนะนำ)',
  threshold: 'ยอดซื้อถึงเกณฑ์ + เติม/คืน/ความปลอดภัย',
  digest_only: 'เฉพาะความปลอดภัย (ส่งสรุปท้ายงาน)',
  all: 'แจ้งเตือนทุกรายการแบบเรียลไทม์',
};

export const WALLET_NOTIFY_PREF_LABELS: Record<WalletNotifyPreference, string> = {
  default: 'ตามค่าหลักของงาน',
  important_only: 'เฉพาะเติม/คืน/ความปลอดภัย',
  threshold: 'ยอดซื้อถึงเกณฑ์ + เติม/คืน/ความปลอดภัย',
  digest_only: 'ไม่แจ้งรายครั้ง (รับสรุปท้ายงาน)',
  all: 'แจ้งเตือนทุกรายการ',
};

const VALID_NOTIFY_MODES: WalletNotifyMode[] = ['important_only', 'threshold', 'digest_only', 'all'];

export function resolveEffectiveNotifyMode(
  wallet?: Pick<WalletAccount, 'notifyPreference'> | null,
  config?: any,
): WalletNotifyMode {
  const walletPref = wallet?.notifyPreference;
  if (walletPref && walletPref !== 'default' && VALID_NOTIFY_MODES.includes(walletPref)) {
    return walletPref;
  }
  const globalMode = config?.walletNotifyMode;
  if (globalMode && VALID_NOTIFY_MODES.includes(globalMode)) {
    return globalMode;
  }
  return 'important_only';
}

export function evaluateNotifyPolicy(
  tx: WalletTransaction,
  wallet: WalletAccount,
  config?: any,
): { allow: boolean; mode: WalletNotifyMode; reason: string } {
  const mode = resolveEffectiveNotifyMode(wallet, config);
  const rawMin = Number(config?.walletNotifyMinAmount);
  const minAmount = Number.isFinite(rawMin) && rawMin >= 0 ? rawMin : 300;
  const isSecurityEvent = ['freeze', 'unfreeze', 'pin_update', 'code_rotate'].includes(tx.type);

  // Critical security events always bypass anti-fatigue rules for fraud protection.
  if (isSecurityEvent) {
    return { allow: true, mode, reason: 'แจ้งเตือนด้านความปลอดภัย (ส่งเสมอ)' };
  }

  if (mode === 'all') {
    return { allow: true, mode, reason: 'โหมดแจ้งเตือนทุกรายการ' };
  }

  if (mode === 'digest_only') {
    return {
      allow: false,
      mode,
      reason: 'งดส่งรายครั้ง (โหมดรับสรุปยอดรวมท้ายงานเท่านั้น)',
    };
  }

  // topup & refund are always considered important financial actions
  if (tx.type === 'topup' || tx.type === 'refund') {
    return { allow: true, mode, reason: 'รายการสำคัญ (เติมเงิน/คืนเงิน)' };
  }

  // tx.type === 'payment'
  if (mode === 'important_only') {
    return {
      allow: false,
      mode,
      reason: 'งดส่งแจ้งเตือนรายครั้งสำหรับยอดซื้อบูธ (ลดการรบกวนผู้ใช้)',
    };
  }

  if (mode === 'threshold') {
    if ((Number(tx.amount) || 0) >= minAmount) {
      return {
        allow: true,
        mode,
        reason: `ยอดซื้อถึงเกณฑ์ขั้นต่ำ (${formatTHB(minAmount)})`,
      };
    }
    return {
      allow: false,
      mode,
      reason: `งดส่งเพราะยอดซื้อต่ำกว่าเกณฑ์ขั้นต่ำ ${formatTHB(minAmount)}`,
    };
  }

  return { allow: true, mode, reason: 'อนุญาตส่งแจ้งเตือน' };
}

export function isValidLinePushUserId(lineUserId?: string): boolean {
  if (!lineUserId) return false;
  const trimmed = lineUserId.trim();
  // LINE Messaging API userId starts with 'U', groupId with 'C', roomId with 'R' followed by 32 hex chars
  return /^[UCR][0-9a-fA-F]{32}$/.test(trimmed);
}

function resolveTaxReceiptBlock(
  taxProfile: TaxProfile | null | undefined,
  config: any,
  amount: number,
) {
  if (!config?.taxReceiptEnabled) return null;
  if (!taxProfile || taxProfile.taxExempt) return null;
  const hasAny =
    Boolean(taxProfile.legalName?.trim()) ||
    Boolean(taxProfile.taxId?.trim()) ||
    Boolean(taxProfile.address?.trim());
  if (!hasAny) return null;

  const includeId = config?.taxReceiptIncludeIdOnCustomerReceipt !== false;
  const maskPersonal = config?.taxReceiptMaskPersonalId !== false;
  const displayTaxId = includeId ? resolveDisplayTaxId(taxProfile, maskPersonal) : '';
  const vat =
    taxProfile.vatRegistered && taxProfile.vatRate > 0 && amount > 0
      ? calculateVatBreakdown(amount, taxProfile.vatRate)
      : null;

  return {
    legalName: taxProfile.legalName,
    entityLabel: taxProfile.entityType === 'individual' ? 'บุคคลธรรมดา' : 'นิติบุคคล',
    branchLabel:
      taxProfile.entityType === 'juristic' && taxProfile.branchCode
        ? taxProfile.branchCode === '00000'
          ? 'สำนักงานใหญ่'
          : `สาขา ${taxProfile.branchCode}`
        : '',
    displayTaxId,
    address: taxProfile.address,
    phone: taxProfile.phone,
    email: taxProfile.email,
    withholdingTaxRate: taxProfile.withholdingTaxRate || 0,
    receiptFooterNote: taxProfile.receiptFooterNote,
    vat,
  };
}

function buildReceiptText(
  tx: WalletTransaction,
  wallet: WalletAccount,
  eventName: string,
  taxBlock: ReturnType<typeof resolveTaxReceiptBlock>,
): string {
  const actionLabel = TX_TYPE_LABELS[tx.type] || tx.type;
  const methodLabel = PAYMENT_METHOD_LABELS[tx.paymentMethod] || tx.paymentMethod;
  const nowStr = new Date().toLocaleString('th-TH', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
  const sign = tx.type === 'topup' ? '+' : tx.type === 'payment' || tx.type === 'refund' ? '-' : '';

  const lines = [
    `แจ้งความเคลื่อนไหวกระเป๋าเงิน Cashless`,
    `งาน: ${eventName}`,
    taxBlock ? `────────────────────` : '',
    taxBlock && taxBlock.legalName
      ? `ผู้ออกใบเสร็จ: ${taxBlock.legalName}${taxBlock.branchLabel ? ` (${taxBlock.branchLabel})` : ''}`
      : '',
    taxBlock && taxBlock.displayTaxId ? `เลขผู้เสียภาษี/บัตร ปชช.: ${taxBlock.displayTaxId}` : '',
    taxBlock && taxBlock.address ? `ที่อยู่: ${taxBlock.address}` : '',
    taxBlock && taxBlock.phone ? `โทร: ${taxBlock.phone}` : '',
    `────────────────────`,
    `รายการ: ${actionLabel}`,
    `ผู้ถือบัตร: ${tx.userName} (โต๊ะ ${wallet.tableId} / ที่นั่ง ${tx.seatId})`,
    `รหัสบัตร: ${tx.ticketId}`,
    `จุดทำรายการ: ${tx.boothName}`,
    `ช่องทาง: ${methodLabel}`,
    tx.amount > 0 ? `จำนวนเงิน: ${sign}${formatTHB(tx.amount)}` : `จำนวนเงิน: -`,
    taxBlock?.vat
      ? `มูลค่าก่อนภาษี: ${formatTHB(taxBlock.vat.netAmount)} | VAT ${taxBlock.vat.vatRate}%: ${formatTHB(taxBlock.vat.vatAmount)}`
      : '',
    `ยอดคงเหลือก่อนรายการ: ${formatTHB(tx.balanceBefore)}`,
    `ยอดคงเหลือล่าสุด: ${formatTHB(tx.balanceAfter)}`,
    tx.referenceNote ? `หมายเหตุ: ${tx.referenceNote}` : '',
    `เวลาทำรายการ: ${nowStr}`,
    `รหัสอ้างอิง: ${tx.txId}`,
    taxBlock?.receiptFooterNote ? `หมายเหตุภาษี: ${taxBlock.receiptFooterNote}` : '',
    `────────────────────`,
    `หากคุณไม่ได้เป็นผู้ทำรายการนี้ กรุณาติดต่อเจ้าหน้าที่เพื่ออายัดบัตรทันที`,
  ].filter(Boolean);

  return lines.join('\n');
}

function buildReceiptHtml(
  tx: WalletTransaction,
  wallet: WalletAccount,
  eventName: string,
  themeColor = '#e11d48',
  taxBlock: ReturnType<typeof resolveTaxReceiptBlock> = null,
): string {
  const actionLabel = TX_TYPE_LABELS[tx.type] || tx.type;
  const methodLabel = PAYMENT_METHOD_LABELS[tx.paymentMethod] || tx.paymentMethod;
  const nowStr = new Date().toLocaleString('th-TH', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
  const isCredit = tx.type === 'topup';
  const isDebit = tx.type === 'payment' || tx.type === 'refund';
  const amountColor = isCredit ? '#059669' : isDebit ? '#e11d48' : '#475569';
  const sign = isCredit ? '+' : isDebit ? '-' : '';
  const safeTheme = /^#[0-9a-fA-F]{6}$/.test(themeColor) ? themeColor : '#e11d48';

  return `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 520px; margin: 0 auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; overflow: hidden;">
      <div style="background: ${safeTheme}; color: #ffffff; padding: 20px 24px;">
        <div style="font-size: 12px; opacity: 0.9; font-weight: 600;">${escapeHtml(eventName)}</div>
        <h2 style="margin: 6px 0 0; font-size: 20px;">แจ้งรายการกระเป๋าเงิน Cashless</h2>
      </div>
      <div style="padding: 24px;">
        <p style="margin: 0 0 12px; font-size: 14px; color: #334155;">
          เรียน คุณ <strong>${escapeHtml(tx.userName)}</strong> (โต๊ะ ${escapeHtml(wallet.tableId)} • ที่นั่ง ${escapeHtml(tx.seatId)})
        </p>
        ${taxBlock ? `
        <div style="background: #f1f5f9; border: 1px solid #cbd5e1; border-radius: 10px; padding: 12px 14px; margin-bottom: 14px; font-size: 11px; color: #334155; line-height: 1.55;">
          <div style="font-weight: 700; color: #0f172a; font-size: 12px;">
            ${escapeHtml(taxBlock.legalName || eventName)}
            ${taxBlock.branchLabel ? `<span style="font-weight: 500; color: #475569;"> (${escapeHtml(taxBlock.branchLabel)})</span>` : ''}
          </div>
          ${taxBlock.displayTaxId ? `<div>เลขประจำตัวผู้เสียภาษี / บัตรประชาชน: <strong style="font-family: monospace;">${escapeHtml(taxBlock.displayTaxId)}</strong></div>` : ''}
          ${taxBlock.address ? `<div>ที่อยู่: ${escapeHtml(taxBlock.address)}</div>` : ''}
          ${(taxBlock.phone || taxBlock.email) ? `<div>${taxBlock.phone ? `โทร: ${escapeHtml(taxBlock.phone)}` : ''}${taxBlock.phone && taxBlock.email ? ' • ' : ''}${taxBlock.email ? `อีเมล: ${escapeHtml(taxBlock.email)}` : ''}</div>` : ''}
        </div>
        ` : ''}
        <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 16px; text-align: center; margin-bottom: 16px;">
          <div style="font-size: 12px; color: #64748b; font-weight: 600;">${escapeHtml(actionLabel)}</div>
          <div style="font-size: 28px; font-weight: 800; color: ${amountColor}; margin-top: 6px; font-family: monospace;">
            ${tx.amount > 0 ? `${sign}${escapeHtml(formatTHB(tx.amount))}` : 'อัปเดตสถานะ'}
          </div>
          ${taxBlock?.vat ? `
          <div style="font-size: 11px; color: #475569; margin-top: 6px; font-family: monospace;">
            ก่อนภาษี ${escapeHtml(formatTHB(taxBlock.vat.netAmount))} • VAT ${escapeHtml(taxBlock.vat.vatRate)}% ${escapeHtml(formatTHB(taxBlock.vat.vatAmount))}
          </div>
          ` : ''}
          <div style="font-size: 13px; color: #0f172a; margin-top: 8px;">
            ยอดคงเหลือล่าสุด: <strong style="font-family: monospace;">${escapeHtml(formatTHB(tx.balanceAfter))}</strong>
          </div>
        </div>
        <table style="width: 100%; border-collapse: collapse; font-size: 13px; color: #334155;">
          <tr><td style="padding: 6px 0; color: #64748b;">รหัสบัตร</td><td style="padding: 6px 0; text-align: right; font-family: monospace;">${escapeHtml(tx.ticketId)}</td></tr>
          <tr><td style="padding: 6px 0; color: #64748b;">จุดทำรายการ</td><td style="padding: 6px 0; text-align: right;">${escapeHtml(tx.boothName)}</td></tr>
          <tr><td style="padding: 6px 0; color: #64748b;">ช่องทาง</td><td style="padding: 6px 0; text-align: right;">${escapeHtml(methodLabel)}</td></tr>
          <tr><td style="padding: 6px 0; color: #64748b;">ยอดก่อนรายการ</td><td style="padding: 6px 0; text-align: right; font-family: monospace;">${escapeHtml(formatTHB(tx.balanceBefore))}</td></tr>
          ${tx.referenceNote ? `<tr><td style="padding: 6px 0; color: #64748b;">หมายเหตุ</td><td style="padding: 6px 0; text-align: right;">${escapeHtml(tx.referenceNote)}</td></tr>` : ''}
          <tr><td style="padding: 6px 0; color: #64748b;">เวลา</td><td style="padding: 6px 0; text-align: right;">${escapeHtml(nowStr)}</td></tr>
          <tr><td style="padding: 6px 0; color: #64748b;">เลขอ้างอิง</td><td style="padding: 6px 0; text-align: right; font-family: monospace; font-size: 11px;">${escapeHtml(tx.txId)}</td></tr>
        </table>
        ${taxBlock?.receiptFooterNote ? `<p style="margin: 12px 0 0; font-size: 11px; color: #475569;">${escapeHtml(taxBlock.receiptFooterNote)}</p>` : ''}
        <p style="margin: 18px 0 0; padding-top: 14px; border-top: 1px solid #e2e8f0; font-size: 11px; color: #64748b; line-height: 1.5;">
          เพื่อความปลอดภัย อีเมลนี้จะไม่แสดงรหัส PIN หรือโค้ดลับของบัตร หากคุณไม่ได้ทำรายการนี้ กรุณาติดต่อเจ้าหน้าที่จุดแอดมินเพื่ออายัดบัตรทันที
        </p>
      </div>
    </div>
  `;
}

export interface WalletDispatchResult {
  suppressedByPolicy?: boolean;
  policyMode?: WalletNotifyMode;
  policyReason?: string;
  email: { status: WalletNotifyStatus; detail: string };
  line: { status: WalletNotifyStatus; detail: string };
}

export async function dispatchWalletNotifications(params: {
  tx: WalletTransaction;
  wallet: WalletAccount;
  recipientEmail?: string;
  recipientLineUserId?: string;
  config?: any;
  taxProfile?: TaxProfile | null;
  forceSend?: boolean;
}): Promise<WalletDispatchResult> {
  const { tx, wallet, config } = params;
  const eventName = config?.eventName || 'EventTicketingPro';
  const themeColor = config?.themeColor || '#e11d48';
  const emailEnabled = config?.walletNotifyEmailEnabled !== false;
  const lineEnabled = config?.walletNotifyLineEnabled !== false;

  const policy = params.forceSend
    ? { allow: true, mode: resolveEffectiveNotifyMode(wallet, config), reason: 'ส่งแบบบังคับ (Manual)' }
    : evaluateNotifyPolicy(tx, wallet, config);

  const targetEmail = (params.recipientEmail || wallet.ownerEmail || '').trim();
  const targetLineUserId = (params.recipientLineUserId || wallet.ownerLineUserId || '').trim();

  if (!policy.allow) {
    const skippedResult: WalletDispatchResult = {
      suppressedByPolicy: true,
      policyMode: policy.mode,
      policyReason: policy.reason,
      email: { status: 'skipped', detail: policy.reason },
      line: { status: 'skipped', detail: policy.reason },
    };
    // Record concise suppression audit log when at least one channel is enabled & bound
    if (emailEnabled && isValidEmail(targetEmail)) {
      await recordNotifyLog({
        ticketId: tx.ticketId,
        walletId: tx.walletId,
        txId: tx.txId,
        channel: 'email',
        recipient: targetEmail,
        status: 'skipped',
        detail: policy.reason,
      });
    } else if (lineEnabled && isValidLinePushUserId(targetLineUserId)) {
      await recordNotifyLog({
        ticketId: tx.ticketId,
        walletId: tx.walletId,
        txId: tx.txId,
        channel: 'line',
        recipient: targetLineUserId,
        status: 'skipped',
        detail: policy.reason,
      });
    }
    return skippedResult;
  }

  // Automatically fetch protected booth/organizer tax profile when global tax receipts are enabled
  let resolvedProfile: TaxProfile | null = params.taxProfile ?? null;
  if (config?.taxReceiptEnabled && resolvedProfile === null) {
    try {
      const isBoothTx = tx.boothId && !['DESK', 'ADMIN'].includes(tx.boothId);
      const preferredId = isBoothTx ? getBoothProfileId(tx.boothId) : getOrganizerProfileId();
      resolvedProfile = await getTaxProfile(preferredId);
      // If booth has no custom profile yet, fall back to organizer profile (unless booth explicitly exempted)
      if (!resolvedProfile && isBoothTx) {
        resolvedProfile = await getTaxProfile(getOrganizerProfileId());
      }
    } catch {
      resolvedProfile = null;
    }
  }

  const taxBlock = resolveTaxReceiptBlock(resolvedProfile, config, tx.amount);

  const textBody = buildReceiptText(tx, wallet, eventName, taxBlock);
  const htmlBody = buildReceiptHtml(tx, wallet, eventName, themeColor, taxBlock);
  const subject = `[${eventName}] ${TX_TYPE_LABELS[tx.type] || tx.type} - ${tx.amount > 0 ? formatTHB(tx.amount) : 'อัปเดตสถานะ'}`;

  const result: WalletDispatchResult = {
    suppressedByPolicy: false,
    policyMode: policy.mode,
    policyReason: policy.reason,
    email: { status: 'skipped', detail: 'ปิดใช้งานหรือไม่มีอีเมล' },
    line: { status: 'skipped', detail: 'ปิดใช้งานหรือไม่มี LINE User ID' },
  };

  // 1) Email notification via existing /api/send-email
  if (emailEnabled && isValidEmail(targetEmail)) {
    try {
      const resp = await fetch('/api/send-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to: [targetEmail],
          subject,
          text: textBody,
          html: htmlBody,
          eventName,
        }),
      });
      if (resp.ok) {
        result.email = { status: 'sent', detail: `ส่งอีเมลสำเร็จถึง ${targetEmail}` };
      } else {
        const errData = await resp.json().catch(() => ({}));
        result.email = {
          status: 'failed',
          detail: errData.error || `ส่งอีเมลไม่สำเร็จ (${resp.status})`,
        };
      }
    } catch (err: any) {
      result.email = { status: 'failed', detail: err?.message || 'เชื่อมต่อระบบอีเมลไม่สำเร็จ' };
    }
    await recordNotifyLog({
      ticketId: tx.ticketId,
      walletId: tx.walletId,
      txId: tx.txId,
      channel: 'email',
      recipient: targetEmail,
      status: result.email.status,
      detail: result.email.detail,
    });
  } else {
    result.email = {
      status: 'skipped',
      detail: !emailEnabled ? 'ปิดการแจ้งเตือนอีเมลในการตั้งค่า' : 'บัตรนี้ไม่มีอีเมลที่ถูกต้อง',
    };
  }

  // 2) LINE Push notification via existing /api/notify
  if (lineEnabled && isValidLinePushUserId(targetLineUserId)) {
    try {
      const hasToken = Boolean(config?.linePushToken);
      const hasChannel = Boolean(config?.lineChannelId && config?.lineChannelSecret);
      let resp: any = null;
      if (hasToken) {
        resp = await sendNotification('line_push', {
          token: config.linePushToken,
          userId: targetLineUserId,
          message: textBody,
        });
      } else if (hasChannel) {
        resp = await sendNotification('line_messaging_api', {
          channelId: config.lineChannelId,
          channelSecret: config.lineChannelSecret,
          targetUserId: targetLineUserId,
          message: textBody,
        });
      } else {
        // Let backend try env vars LINE_CHANNEL_ACCESS_TOKEN / LINE_CHANNEL_ID
        resp = await sendNotification('line_push', {
          userId: targetLineUserId,
          message: textBody,
        });
      }

      if (resp && resp.success) {
        result.line = { status: 'sent', detail: `ส่ง LINE Push สำเร็จ` };
      } else {
        result.line = { status: 'skipped', detail: 'ยังไม่ได้ตั้งค่า LINE Messaging API Token' };
      }
    } catch (err: any) {
      result.line = { status: 'failed', detail: err?.message || 'ส่ง LINE Push ไม่สำเร็จ' };
    }
    await recordNotifyLog({
      ticketId: tx.ticketId,
      walletId: tx.walletId,
      txId: tx.txId,
      channel: 'line',
      recipient: targetLineUserId,
      status: result.line.status,
      detail: result.line.detail,
    });
  } else {
    result.line = {
      status: 'skipped',
      detail: !lineEnabled
        ? 'ปิดการแจ้งเตือน LINE ในการตั้งค่า'
        : targetLineUserId
          ? 'ต้องใช้ LINE User ID จาก Messaging API (ขึ้นต้นด้วย U และยาว 33 ตัวอักษร)'
          : 'ยังไม่ได้ผูก LINE User ID กับบัตรนี้',
    };
  }

  return result;
}

export async function sendTicketStatementEmail(params: {
  ticketId: string;
  userName: string;
  tableId: string;
  recipientEmail: string;
  entries: WalletTransaction[];
  config?: any;
}): Promise<{ ok: boolean; message: string }> {
  const { ticketId, userName, tableId, recipientEmail, entries, config } = params;
  if (!isValidEmail(recipientEmail)) {
    return { ok: false, message: 'รูปแบบอีเมลผู้รับไม่ถูกต้อง' };
  }
  const eventName = config?.eventName || 'EventTicketingPro';
  const safeTheme = /^#[0-9a-fA-F]{6}$/.test(config?.themeColor || '') ? config.themeColor : '#e11d48';

  const totalTopUp = entries.filter((e) => e.type === 'topup').reduce((s, e) => s + (e.amount || 0), 0);
  const totalSpent = entries.filter((e) => e.type === 'payment').reduce((s, e) => s + (e.amount || 0), 0);
  const totalRefund = entries.filter((e) => e.type === 'refund').reduce((s, e) => s + (e.amount || 0), 0);

  let organizerTaxBlock: ReturnType<typeof resolveTaxReceiptBlock> = null;
  if (config?.taxReceiptEnabled) {
    try {
      const orgProfile = await getTaxProfile(getOrganizerProfileId());
      organizerTaxBlock = resolveTaxReceiptBlock(orgProfile, config, totalSpent);
    } catch {
      organizerTaxBlock = null;
    }
  }

  const rowsHtml = entries
    .slice(0, 60)
    .map((e) => {
      const timeStr = e.createdAt?.toDate
        ? e.createdAt.toDate().toLocaleString('th-TH', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })
        : '-';
      const isCredit = e.type === 'topup';
      const isDebit = e.type === 'payment' || e.type === 'refund';
      const sign = isCredit ? '+' : isDebit ? '-' : '';
      return `
        <tr style="border-bottom: 1px solid #f1f5f9;">
          <td style="padding: 8px 6px; font-size: 11px; color: #64748b;">${escapeHtml(timeStr)}</td>
          <td style="padding: 8px 6px; font-size: 12px;">${escapeHtml(TX_TYPE_LABELS[e.type] || e.type)}<br/><span style="font-size: 10px; color: #94a3b8;">${escapeHtml(e.boothName)}</span></td>
          <td style="padding: 8px 6px; font-size: 12px; text-align: right; font-family: monospace; color: ${isCredit ? '#059669' : isDebit ? '#e11d48' : '#64748b'};">${e.amount > 0 ? `${sign}${escapeHtml(formatTHB(e.amount))}` : '-'}</td>
          <td style="padding: 8px 6px; font-size: 12px; text-align: right; font-family: monospace;">${escapeHtml(formatTHB(e.balanceAfter))}</td>
        </tr>
      `;
    })
    .join('');

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 16px; overflow: hidden;">
      <div style="background: ${safeTheme}; color: #fff; padding: 20px 24px;">
        <div style="font-size: 12px; opacity: 0.9;">${escapeHtml(eventName)}</div>
        <h2 style="margin: 6px 0 0; font-size: 20px;">สรุปรายงานการใช้จ่ายกระเป๋าเงิน Cashless</h2>
      </div>
      <div style="padding: 20px 24px;">
        ${organizerTaxBlock ? `
        <div style="background: #f1f5f9; border: 1px solid #cbd5e1; border-radius: 10px; padding: 12px 14px; margin-bottom: 14px; font-size: 11px; color: #334155; line-height: 1.55;">
          <div style="font-weight: 700; color: #0f172a; font-size: 12px;">
            ${escapeHtml(organizerTaxBlock.legalName || eventName)}
            ${organizerTaxBlock.branchLabel ? `<span style="font-weight: 500; color: #475569;"> (${escapeHtml(organizerTaxBlock.branchLabel)})</span>` : ''}
          </div>
          ${organizerTaxBlock.displayTaxId ? `<div>เลขผู้เสียภาษี/บัตรประชาชน: <strong style="font-family: monospace;">${escapeHtml(organizerTaxBlock.displayTaxId)}</strong></div>` : ''}
          ${organizerTaxBlock.address ? `<div>ที่อยู่: ${escapeHtml(organizerTaxBlock.address)}</div>` : ''}
          ${organizerTaxBlock.phone ? `<div>โทร: ${escapeHtml(organizerTaxBlock.phone)}</div>` : ''}
        </div>
        ` : ''}
        <p style="font-size: 14px; color: #334155; margin: 0 0 14px;">
          ผู้ถือบัตร: <strong>${escapeHtml(userName)}</strong> • โต๊ะ ${escapeHtml(tableId)} • รหัสบัตร <span style="font-family: monospace;">${escapeHtml(ticketId)}</span>
        </p>
        <div style="display: flex; gap: 10px; margin-bottom: 16px; font-size: 12px;">
          <div style="flex: 1; background: #ecfdf5; border-radius: 10px; padding: 10px;">เติมรวม<br/><strong style="font-family: monospace; color: #059669;">${escapeHtml(formatTHB(totalTopUp))}</strong></div>
          <div style="flex: 1; background: #fff1f2; border-radius: 10px; padding: 10px;">จ่ายบูธรวม<br/><strong style="font-family: monospace; color: #e11d48;">${escapeHtml(formatTHB(totalSpent))}</strong></div>
          <div style="flex: 1; background: #fffbeb; border-radius: 10px; padding: 10px;">คืนเงินรวม<br/><strong style="font-family: monospace; color: #d97706;">${escapeHtml(formatTHB(totalRefund))}</strong></div>
        </div>
        <table style="width: 100%; border-collapse: collapse;">
          <thead>
            <tr style="background: #f8fafc; text-align: left; font-size: 11px; color: #64748b;">
              <th style="padding: 8px 6px;">เวลา</th>
              <th style="padding: 8px 6px;">รายการ / บูธ</th>
              <th style="padding: 8px 6px; text-align: right;">จำนวน</th>
              <th style="padding: 8px 6px; text-align: right;">คงเหลือ</th>
            </tr>
          </thead>
          <tbody>${rowsHtml || '<tr><td colspan="4" style="padding: 16px; text-align: center; color: #94a3b8;">ไม่มีรายการ</td></tr>'}</tbody>
        </table>
        ${organizerTaxBlock?.receiptFooterNote ? `<p style="margin: 12px 0 0; font-size: 11px; color: #64748b;">${escapeHtml(organizerTaxBlock.receiptFooterNote)}</p>` : ''}
      </div>
    </div>
  `;

  const taxTextHeader = organizerTaxBlock
    ? `\nผู้ออกเอกสาร: ${organizerTaxBlock.legalName}${organizerTaxBlock.branchLabel ? ` (${organizerTaxBlock.branchLabel})` : ''}${organizerTaxBlock.displayTaxId ? `\nเลขผู้เสียภาษี/บัตร ปชช.: ${organizerTaxBlock.displayTaxId}` : ''}`
    : '';
  const text = `สรุปรายงานการใช้จ่าย Cashless (${eventName})${taxTextHeader}\nบัตร: ${ticketId} (${userName})\nเติมรวม: ${formatTHB(totalTopUp)}\nจ่ายบูธรวม: ${formatTHB(totalSpent)}\nคืนเงินรวม: ${formatTHB(totalRefund)}\nจำนวนรายการทั้งหมด: ${entries.length} รายการ`;

  try {
    const resp = await fetch('/api/send-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        to: [recipientEmail.trim()],
        subject: `[${eventName}] สรุปรายงานกระเป๋าเงิน Cashless (บัตร ${ticketId})`,
        text,
        html,
        eventName,
      }),
    });
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      return { ok: false, message: err.error || 'ส่งรายงานทางอีเมลไม่สำเร็จ' };
    }
    return { ok: true, message: `ส่งรายงานสรุปทางอีเมลถึง ${recipientEmail.trim()} สำเร็จแล้ว` };
  } catch (err: any) {
    return { ok: false, message: err?.message || 'เชื่อมต่อระบบอีเมลไม่สำเร็จ' };
  }
}

export async function sendTicketSummaryLine(params: {
  summary: TicketWalletReportSummary;
  config?: any;
}): Promise<{ ok: boolean; status: WalletNotifyStatus; message: string }> {
  const { summary, config } = params;
  const lineUserId = (summary.ownerLineUserId || '').trim();
  if (!isValidLinePushUserId(lineUserId)) {
    return { ok: false, status: 'skipped', message: 'ไม่มี LINE User ID ที่ถูกต้อง' };
  }

  const eventName = config?.eventName || 'EventTicketingPro';
  const lines = [
    `สรุปยอดกระเป๋าเงิน Cashless ท้ายงาน`,
    `งาน: ${eventName}`,
    `────────────────────`,
    `ผู้ถือบัตร: ${summary.userName} (โต๊ะ ${summary.tableId})`,
    `รหัสบัตร: ${summary.ticketId}`,
    `เติมเงินรวม: ${formatTHB(summary.totalToppedUp)}`,
    `สแกนจ่ายบูธรวม: ${formatTHB(summary.totalSpent)}`,
    `คืนเงินรวม: ${formatTHB(summary.totalRefunded)}`,
    `ยอดคงเหลือล่าสุด: ${formatTHB(summary.lastBalanceAfter)}`,
    `จำนวนรายการทั้งหมด: ${summary.entryCount} รายการ`,
    `────────────────────`,
    `ขอบคุณที่ร่วมกิจกรรมกับเรา`,
  ];
  const message = lines.join('\n');

  try {
    let resp: any = null;
    if (config?.linePushToken) {
      resp = await sendNotification('line_push', {
        token: config.linePushToken,
        userId: lineUserId,
        message,
      });
    } else if (config?.lineChannelId && config?.lineChannelSecret) {
      resp = await sendNotification('line_messaging_api', {
        channelId: config.lineChannelId,
        channelSecret: config.lineChannelSecret,
        targetUserId: lineUserId,
        message,
      });
    } else {
      resp = await sendNotification('line_push', {
        userId: lineUserId,
        message,
      });
    }

    if (resp && resp.success) {
      return { ok: true, status: 'sent', message: 'ส่งสรุปทาง LINE Push สำเร็จ' };
    }
    return { ok: false, status: 'skipped', message: 'ยังไม่ได้ตั้งค่า LINE Messaging API Token' };
  } catch (err: any) {
    return { ok: false, status: 'failed', message: err?.message || 'ส่งสรุปทาง LINE ไม่สำเร็จ' };
  }
}

export interface BulkSummaryItemResult {
  ticketId: string;
  userName: string;
  emailStatus: WalletNotifyStatus;
  lineStatus: WalletNotifyStatus;
  detail: string;
}

export async function sendBulkEventSummaries(params: {
  summaries: TicketWalletReportSummary[];
  fallbackEmailByTicketId: Record<string, string>;
  loadEntries: (ticketId: string) => Promise<WalletTransaction[]>;
  sendEmail: boolean;
  sendLine: boolean;
  config?: any;
  shouldCancel?: () => boolean;
  onProgress?: (progress: {
    done: number;
    total: number;
    sentEmail: number;
    sentLine: number;
    failed: number;
    skipped: number;
    lastItem: BulkSummaryItemResult;
  }) => void;
}): Promise<{
  cancelled: boolean;
  total: number;
  sentEmail: number;
  sentLine: number;
  failed: number;
  skipped: number;
  results: BulkSummaryItemResult[];
}> {
  const { summaries, fallbackEmailByTicketId, loadEntries, sendEmail, sendLine, config, shouldCancel, onProgress } = params;
  const total = summaries.length;
  const batchTxId = `summary_${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`;
  const results: BulkSummaryItemResult[] = [];
  let sentEmail = 0;
  let sentLine = 0;
  let failed = 0;
  let skipped = 0;
  let cancelled = false;

  for (let i = 0; i < total; i += 1) {
    if (shouldCancel?.()) {
      cancelled = true;
      break;
    }
    const summary = summaries[i];
    const targetEmail = (summary.ownerEmail || fallbackEmailByTicketId[summary.ticketId] || '').trim();
    const targetLine = (summary.ownerLineUserId || '').trim();
    let emailStatus: WalletNotifyStatus = 'skipped';
    let lineStatus: WalletNotifyStatus = 'skipped';
    const notes: string[] = [];

    if (sendEmail && isValidEmail(targetEmail)) {
      try {
        const entries = await loadEntries(summary.ticketId);
        const res = await sendTicketStatementEmail({
          ticketId: summary.ticketId,
          userName: summary.userName,
          tableId: summary.tableId,
          recipientEmail: targetEmail,
          entries,
          config,
        });
        if (res.ok) {
          emailStatus = 'sent';
          sentEmail += 1;
          notes.push('อีเมล ✓');
        } else {
          emailStatus = 'failed';
          failed += 1;
          notes.push(`อีเมล ✕ (${res.message})`);
        }
        await recordNotifyLog({
          ticketId: summary.ticketId,
          walletId: `${summary.ticketId}_summary`,
          txId: batchTxId,
          channel: 'email',
          recipient: targetEmail,
          status: emailStatus,
          detail: `[สรุปท้ายงาน] ${res.message}`,
        });
      } catch (err: any) {
        emailStatus = 'failed';
        failed += 1;
        notes.push(`อีเมล ✕`);
        await recordNotifyLog({
          ticketId: summary.ticketId,
          walletId: `${summary.ticketId}_summary`,
          txId: batchTxId,
          channel: 'email',
          recipient: targetEmail,
          status: 'failed',
          detail: `[สรุปท้ายงาน] ${err?.message || 'ส่งไม่สำเร็จ'}`,
        });
      }
    } else if (sendEmail) {
      notes.push('ไม่มีอีเมล');
    }

    if (sendLine && isValidLinePushUserId(targetLine)) {
      const res = await sendTicketSummaryLine({ summary, config });
      lineStatus = res.status;
      if (res.status === 'sent') {
        sentLine += 1;
        notes.push('LINE ✓');
      } else if (res.status === 'failed') {
        failed += 1;
        notes.push(`LINE ✕`);
      } else {
        notes.push(`LINE ข้าม`);
      }
      await recordNotifyLog({
        ticketId: summary.ticketId,
        walletId: `${summary.ticketId}_summary`,
        txId: batchTxId,
        channel: 'line',
        recipient: targetLine,
        status: res.status,
        detail: `[สรุปท้ายงาน] ${res.message}`,
      });
    } else if (sendLine) {
      notes.push('ไม่มี LINE ID');
    }

    if (emailStatus === 'skipped' && lineStatus === 'skipped') {
      skipped += 1;
    }

    const lastItem: BulkSummaryItemResult = {
      ticketId: summary.ticketId,
      userName: summary.userName,
      emailStatus,
      lineStatus,
      detail: notes.join(' • ') || 'ข้าม',
    };
    results.push(lastItem);
    onProgress?.({
      done: i + 1,
      total,
      sentEmail,
      sentLine,
      failed,
      skipped,
      lastItem,
    });

    // Gentle pacing between external email/LINE API calls
    if (i < total - 1) {
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  return { cancelled, total, sentEmail, sentLine, failed, skipped, results };
}
