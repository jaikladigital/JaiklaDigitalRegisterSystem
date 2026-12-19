/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unused-vars, prefer-const, no-empty, react-hooks/exhaustive-deps */
export type ZoneType = string;

export interface ZoneConfig {
  id: ZoneType;
  name: string;
  pricePerSeat: number;
  colorClass: string;
  bgColorClass: string;
  textClass?: string;
  ringClass?: string;
  borderClass?: string;
  bankAccount: string;
  bankName?: string;
  bankAccountName?: string;
  seatsPerTable?: number;
  color?: string; // Hex color for the ticket QR border/header
  layoutOrder?: number; // Sorting order (1 is closest to stage)
  layoutPosition?: 'center' | 'left_wing' | 'right_wing';
}

export interface Seat {
  id: number; // 1-10
  status: 'available' | 'locked' | 'paid';
  ticketId?: string;
  lockedUntil?: number;
  lockedBySession?: string;
}

export interface Table {
  id: string; // T01 - T100
  zoneId: ZoneType;
  seats: Seat[];
}

export interface SurveyPayload {
  id: string;
  ticketId: string;
  seatId?: number;
  ratings: Record<string, number>; // topicId -> rating (1, 2, 3)
  comment?: string;
  timestamp: number;
}

export interface PendingEmail {
  id: string;
  to: string[];
  subject: string;
  text: string;
  html: string;
  attachments: { filename: string; content: string }[];
  status: 'pending' | 'sent';
  createdAt: number;
  eventName?: string;
}

export interface TicketPayload {
  id: string;
  userName: string;
  phone: string;
  email: string;
  tableId: string;
  seatIds: number[];
  totalAmount: number;
  paymentMethod: string;
  status: 'pending' | 'slip_verified' | 'paid';
  slipUrl?: string;
  qrCodeUrl: string;
  checkInTime?: string;
  checkedInSeats?: number[];
  drinksRedeemed: number;
  drinkHistory?: Record<string, number>;
  drinkHistoryBySeat?: Record<number, Record<string, number>>;
  isSponsor?: boolean;
  sponsorValue?: number;
  isMock?: boolean;
}

export interface EventBooth {
  id: string;
  name: string;
  ownerName: string;
  phone: string;
  promptpayId: string;
  promptpayName: string;
  description?: string;
  rentFee: number;
  commissionRate: number;
  createdAt: string;
}

export interface BoothScanLog {
  id: string;
  boothId: string;
  boothName: string;
  ticketId: string;
  seatId?: number;
  userName: string;
  phone: string;
  timestamp: string;
  salesAmount: number;
  notes?: string;
  paymentMethod?: 'promptpay' | 'cash' | 'wallet' | 'log_only';
  walletTxId?: string;
}

export type WalletStatus = 'active' | 'frozen' | 'closed';

export type WalletTxType =
  | 'topup'
  | 'payment'
  | 'refund'
  | 'freeze'
  | 'unfreeze'
  | 'pin_update'
  | 'code_rotate';

export type WalletPaymentMethod =
  | 'cash'
  | 'transfer'
  | 'promptpay'
  | 'wallet'
  | 'system';

export type WalletNotifyMode = 'important_only' | 'threshold' | 'digest_only' | 'all';

export type WalletNotifyPreference = 'default' | WalletNotifyMode;

export interface WalletAccount {
  walletId: string;
  ticketId: string;
  seatId: number;
  tableId: string;
  userName: string;
  balance: number;
  totalToppedUp: number;
  totalSpent: number;
  totalRefunded: number;
  status: WalletStatus;
  walletCode: string;
  pinEnabled: boolean;
  pinHash?: string;
  pinSalt?: string;
  ownerEmail?: string;
  ownerLineUserId?: string;
  notifyPreference?: WalletNotifyPreference;
  version: number;
  createdAt?: any;
  updatedAt?: any;
  updatedBy: string;
}

export interface WalletTransaction {
  txId: string;
  walletId: string;
  ticketId: string;
  seatId: number;
  userName: string;
  type: WalletTxType;
  amount: number;
  balanceBefore: number;
  balanceAfter: number;
  boothId: string;
  boothName: string;
  paymentMethod: WalletPaymentMethod;
  referenceNote: string;
  staffUid: string;
  staffEmail: string;
  createdAt?: any;
}

export interface TicketWalletReportSummary {
  ticketId: string;
  userName: string;
  tableId: string;
  totalToppedUp: number;
  totalSpent: number;
  totalRefunded: number;
  entryCount: number;
  lastTxId: string;
  lastTxType: WalletTxType;
  lastAmount: number;
  lastBalanceAfter: number;
  ownerEmail?: string;
  ownerLineUserId?: string;
  updatedAt?: any;
}

export type WalletNotifyChannel = 'email' | 'line';
export type WalletNotifyStatus = 'sent' | 'skipped' | 'failed';

export interface WalletNotifyLog {
  logId: string;
  ticketId: string;
  walletId: string;
  txId: string;
  channel: WalletNotifyChannel;
  recipient: string;
  status: WalletNotifyStatus;
  detail: string;
  staffUid: string;
  createdAt?: any;
}

export type TaxEntityType = 'individual' | 'juristic';

export interface TaxProfile {
  profileId: string; // 'organizer' or 'booth_<boothId>'
  scope: 'organizer' | 'booth';
  boothId: string; // 'ORGANIZER' or actual boothId
  taxExempt: boolean;
  entityType: TaxEntityType;
  legalName: string;
  branchCode: string; // e.g. '00000' for Head Office
  taxId: string; // 13-digit Thai National ID or Tax ID
  vatRegistered: boolean;
  vatRate: number; // e.g. 7
  withholdingTaxRate: number; // e.g. 0, 1, 3, 5
  address: string;
  phone: string;
  email: string;
  receiptFooterNote: string;
  updatedAt?: any;
  updatedBy: string;
}



