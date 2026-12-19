import {
  collection,
  doc,
  getDoc,
  getDocs,
  serverTimestamp,
  setDoc,
} from 'firebase/firestore';
import { auth, db, handleFirestoreError, OperationType } from './firebase';
import { TaxProfile } from '../types';

export const TAX_PROFILES_COLLECTION = 'taxProfiles';

export function sanitizeProfileIdSegment(raw: string): string {
  return String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
}

export function getOrganizerProfileId(): string {
  return 'organizer';
}

export function getBoothProfileId(boothId: string): string {
  const safe = sanitizeProfileIdSegment(boothId);
  if (!safe) throw new Error('รหัสบูธไม่ถูกต้อง');
  return `booth_${safe}`;
}

export function createEmptyTaxProfile(
  scope: 'organizer' | 'booth',
  boothId = 'ORGANIZER',
  defaults?: Partial<TaxProfile>,
): TaxProfile {
  const safeBoothId = scope === 'organizer' ? 'ORGANIZER' : boothId;
  return {
    profileId: scope === 'organizer' ? getOrganizerProfileId() : getBoothProfileId(safeBoothId),
    scope,
    boothId: safeBoothId,
    taxExempt: false,
    entityType: 'juristic',
    legalName: defaults?.legalName || '',
    branchCode: defaults?.branchCode || '00000',
    taxId: defaults?.taxId || '',
    vatRegistered: false,
    vatRate: 7,
    withholdingTaxRate: 0,
    address: defaults?.address || '',
    phone: defaults?.phone || '',
    email: defaults?.email || '',
    receiptFooterNote: defaults?.receiptFooterNote || 'เอกสารนี้ออกโดยระบบอิเล็กทรอนิกส์',
    updatedBy: defaults?.updatedBy || '',
  };
}

export function validateThaiTaxId(raw: string): {
  valid: boolean;
  cleaned: string;
  error?: string;
} {
  const cleaned = String(raw || '').replace(/\D/g, '');
  if (!cleaned) {
    return { valid: true, cleaned: '' };
  }
  if (cleaned.length !== 13) {
    return {
      valid: false,
      cleaned,
      error: 'เลขประจำตัวผู้เสียภาษี / บัตรประชาชนต้องมี 13 หลัก',
    };
  }
  // Official Thai MOD-11 checksum verification
  let sum = 0;
  for (let i = 0; i < 12; i += 1) {
    sum += Number(cleaned[i]) * (13 - i);
  }
  const checkDigit = (11 - (sum % 11)) % 10;
  if (checkDigit !== Number(cleaned[12])) {
    return {
      valid: false,
      cleaned,
      error: 'เลขตรวจสอบ (Checksum) ไม่ถูกต้อง กรุณาตรวจสอบตัวเลข 13 หลักอีกครั้ง',
    };
  }
  return { valid: true, cleaned };
}

export function formatThaiTaxId(raw?: string): string {
  const d = String(raw || '').replace(/\D/g, '');
  if (d.length !== 13) return raw || '';
  return `${d[0]}-${d.slice(1, 5)}-${d.slice(5, 10)}-${d.slice(10, 12)}-${d[12]}`;
}

export function maskThaiTaxId(raw?: string): string {
  const d = String(raw || '').replace(/\D/g, '');
  if (d.length !== 13) return raw ? '••••••••••' : '';
  return `${d[0]}-${d.slice(1, 5)}-•••••-••-${d[12]}`;
}

export function calculateVatBreakdown(grossAmount: number, vatRate: number) {
  const gross = Math.max(0, Number(grossAmount) || 0);
  const rate = Math.max(0, Math.min(100, Number(vatRate) || 0));
  if (rate <= 0 || gross <= 0) {
    return { netAmount: gross, vatAmount: 0, grossAmount: gross, vatRate: 0 };
  }
  const net = Math.round(((gross * 100) / (100 + rate) + Number.EPSILON) * 100) / 100;
  const vat = Math.round((gross - net + Number.EPSILON) * 100) / 100;
  return { netAmount: net, vatAmount: vat, grossAmount: gross, vatRate: rate };
}

export async function getTaxProfile(profileId: string): Promise<TaxProfile | null> {
  const safeId = sanitizeProfileIdSegment(profileId);
  if (!safeId) return null;
  const path = `${TAX_PROFILES_COLLECTION}/${safeId}`;
  try {
    const snap = await getDoc(doc(db, TAX_PROFILES_COLLECTION, safeId));
    return snap.exists() ? (snap.data() as TaxProfile) : null;
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, path);
    return null;
  }
}

export async function listTaxProfiles(): Promise<TaxProfile[]> {
  try {
    const snap = await getDocs(collection(db, TAX_PROFILES_COLLECTION));
    const items: TaxProfile[] = [];
    snap.forEach((d) => items.push(d.data() as TaxProfile));
    return items;
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, TAX_PROFILES_COLLECTION);
    throw err;
  }
}

export async function saveTaxProfile(
  profile: TaxProfile,
  options?: { requireMerchantDetails?: boolean; globalTaxEnabled?: boolean },
): Promise<TaxProfile> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('กรุณาเข้าสู่ระบบด้วยบัญชีแอดมินก่อนบันทึกข้อมูลภาษี');
  }

  const safeProfileId = sanitizeProfileIdSegment(profile.profileId);
  if (!safeProfileId) {
    throw new Error('รหัสโปรไฟล์ภาษีไม่ถูกต้อง');
  }

  const taxIdCheck = validateThaiTaxId(profile.taxId);
  if (!profile.taxExempt && profile.taxId.trim() && !taxIdCheck.valid) {
    throw new Error(taxIdCheck.error || 'เลขประจำตัวผู้เสียภาษีไม่ถูกต้อง');
  }

  const shouldEnforceRequired =
    Boolean(options?.globalTaxEnabled) &&
    Boolean(options?.requireMerchantDetails) &&
    !profile.taxExempt;

  if (shouldEnforceRequired) {
    if (!profile.legalName.trim()) {
      throw new Error('กรุณากรอกชื่อบริษัท / ร้านค้า / เจ้าของกิจกรรม');
    }
    if (!taxIdCheck.cleaned) {
      throw new Error('กรุณากรอกเลขบัตรประชาชน / เลขประจำตัวผู้เสียภาษี 13 หลัก (หรือเปิด "ยกเว้นข้อมูลภาษี")');
    }
    if (!profile.address.trim()) {
      throw new Error('กรุณากรอกที่อยู่ออกใบเสร็จ/ใบกำกับภาษี');
    }
  }

  const vatRate = Math.max(0, Math.min(100, Number(profile.vatRate) || 0));
  const whtRate = Math.max(0, Math.min(100, Number(profile.withholdingTaxRate) || 0));

  const payload: TaxProfile = {
    profileId: safeProfileId,
    scope: profile.scope === 'booth' ? 'booth' : 'organizer',
    boothId: (profile.boothId || 'ORGANIZER').trim().slice(0, 100),
    taxExempt: Boolean(profile.taxExempt),
    entityType: profile.entityType === 'individual' ? 'individual' : 'juristic',
    legalName: profile.legalName.trim().slice(0, 180),
    branchCode: (profile.branchCode || '00000').replace(/[^0-9A-Za-zก-๙ -]/g, '').trim().slice(0, 32),
    taxId: taxIdCheck.cleaned,
    vatRegistered: Boolean(profile.vatRegistered),
    vatRate,
    withholdingTaxRate: whtRate,
    address: profile.address.trim().slice(0, 400),
    phone: profile.phone.trim().slice(0, 40),
    email: profile.email.trim().slice(0, 160),
    receiptFooterNote: profile.receiptFooterNote.trim().slice(0, 240),
    updatedAt: serverTimestamp(),
    updatedBy: user.uid,
  };

  const path = `${TAX_PROFILES_COLLECTION}/${safeProfileId}`;
  try {
    await setDoc(doc(db, TAX_PROFILES_COLLECTION, safeProfileId), payload);
    return payload;
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
    throw err;
  }
}

export function resolveDisplayTaxId(
  profile: TaxProfile,
  maskPersonalId = true,
): string {
  if (!profile.taxId) return '';
  if (profile.entityType === 'individual' && maskPersonalId) {
    return maskThaiTaxId(profile.taxId);
  }
  return formatThaiTaxId(profile.taxId);
}
