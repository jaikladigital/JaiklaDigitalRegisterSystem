import React, { useEffect, useMemo, useState, useCallback } from 'react';
import {
  Receipt,
  Building2,
  User,
  ShieldCheck,
  CheckCircle2,
  AlertCircle,
  Loader2,
  Eye,
  EyeOff,
  Save,
  Ban,
} from 'lucide-react';
import { EventBooth, TaxProfile } from '../types';
import {
  createEmptyTaxProfile,
  formatThaiTaxId,
  getBoothProfileId,
  getOrganizerProfileId,
  listTaxProfiles,
  resolveDisplayTaxId,
  saveTaxProfile,
  validateThaiTaxId,
} from '../lib/taxProfileService';

interface TaxReceiptSettingsPanelProps {
  booths: EventBooth[];
  localConfig: any;
  onSaveGlobalTaxSettings: (settings: {
    taxReceiptEnabled: boolean;
    taxReceiptRequireMerchantDetails: boolean;
    taxReceiptIncludeIdOnCustomerReceipt: boolean;
    taxReceiptMaskPersonalId: boolean;
  }) => Promise<void>;
  onNotify: (msg: string, type?: 'success' | 'error' | 'warning' | 'info') => void;
}

export default function TaxReceiptSettingsPanel({
  booths,
  localConfig,
  onSaveGlobalTaxSettings,
  onNotify,
}: TaxReceiptSettingsPanelProps) {
  const [taxReceiptEnabled, setTaxReceiptEnabled] = useState(Boolean(localConfig?.taxReceiptEnabled));
  const [requireMerchantDetails, setRequireMerchantDetails] = useState(
    Boolean(localConfig?.taxReceiptRequireMerchantDetails),
  );
  const [includeIdOnReceipt, setIncludeIdOnReceipt] = useState(
    localConfig?.taxReceiptIncludeIdOnCustomerReceipt !== false,
  );
  const [maskPersonalId, setMaskPersonalId] = useState(
    localConfig?.taxReceiptMaskPersonalId !== false,
  );
  const [isSavingGlobal, setIsSavingGlobal] = useState(false);

  const [profiles, setProfiles] = useState<TaxProfile[]>([]);
  const [isLoadingProfiles, setIsLoadingProfiles] = useState(false);
  const [selectedProfileId, setSelectedProfileId] = useState<string>(getOrganizerProfileId());
  const [draft, setDraft] = useState<TaxProfile>(() =>
    createEmptyTaxProfile('organizer', 'ORGANIZER', {
      legalName: localConfig?.consentCompanyName || localConfig?.eventName || '',
    }),
  );
  const [showTaxIdPlain, setShowTaxIdPlain] = useState(false);
  const [isSavingProfile, setIsSavingProfile] = useState(false);

  useEffect(() => {
    setTaxReceiptEnabled(Boolean(localConfig?.taxReceiptEnabled));
    setRequireMerchantDetails(Boolean(localConfig?.taxReceiptRequireMerchantDetails));
    setIncludeIdOnReceipt(localConfig?.taxReceiptIncludeIdOnCustomerReceipt !== false);
    setMaskPersonalId(localConfig?.taxReceiptMaskPersonalId !== false);
  }, [
    localConfig?.taxReceiptEnabled,
    localConfig?.taxReceiptRequireMerchantDetails,
    localConfig?.taxReceiptIncludeIdOnCustomerReceipt,
    localConfig?.taxReceiptMaskPersonalId,
  ]);

  const refreshProfiles = useCallback(async () => {
    setIsLoadingProfiles(true);
    try {
      const list = await listTaxProfiles();
      setProfiles(list);
    } catch {
      // Quietly keep empty if not yet created or permission denied
    } finally {
      setIsLoadingProfiles(false);
    }
  }, []);

  useEffect(() => {
    refreshProfiles();
  }, [refreshProfiles]);

  const profileMap = useMemo(() => {
    const map = new Map<string, TaxProfile>();
    profiles.forEach((p) => map.set(p.profileId, p));
    return map;
  }, [profiles]);

  useEffect(() => {
    const existing = profileMap.get(selectedProfileId);
    if (existing) {
      setDraft({ ...existing });
      return;
    }
    if (selectedProfileId === getOrganizerProfileId()) {
      setDraft(
        createEmptyTaxProfile('organizer', 'ORGANIZER', {
          legalName: localConfig?.consentCompanyName || localConfig?.eventName || '',
        }),
      );
    } else {
      const boothId = selectedProfileId.replace(/^booth_/, '');
      const booth = booths.find((b) => getBoothProfileId(b.id) === selectedProfileId);
      setDraft(
        createEmptyTaxProfile('booth', booth?.id || boothId, {
          legalName: booth?.name || '',
          phone: booth?.phone || '',
        }),
      );
    }
  }, [selectedProfileId, profileMap, booths, localConfig?.consentCompanyName, localConfig?.eventName]);

  const taxIdValidation = useMemo(() => validateThaiTaxId(draft.taxId), [draft.taxId]);

  const handleSaveGlobalToggle = async (overrides?: {
    taxReceiptEnabled?: boolean;
    taxReceiptRequireMerchantDetails?: boolean;
    taxReceiptIncludeIdOnCustomerReceipt?: boolean;
    taxReceiptMaskPersonalId?: boolean;
  }) => {
    const next = {
      taxReceiptEnabled: overrides?.taxReceiptEnabled ?? taxReceiptEnabled,
      taxReceiptRequireMerchantDetails:
        overrides?.taxReceiptRequireMerchantDetails ?? requireMerchantDetails,
      taxReceiptIncludeIdOnCustomerReceipt:
        overrides?.taxReceiptIncludeIdOnCustomerReceipt ?? includeIdOnReceipt,
      taxReceiptMaskPersonalId: overrides?.taxReceiptMaskPersonalId ?? maskPersonalId,
    };
    setIsSavingGlobal(true);
    try {
      await onSaveGlobalTaxSettings(next);
      onNotify(
        next.taxReceiptEnabled
          ? 'เปิดใช้งานระบบเก็บข้อมูลภาษี & ใบเสร็จแล้ว'
          : 'ตั้งค่ายกเว้นระบบภาษีสำหรับกิจกรรมนี้เรียบร้อยแล้ว',
        'success',
      );
    } catch (err: any) {
      onNotify(err?.message || 'บันทึกการตั้งค่าระบบภาษีไม่สำเร็จ', 'error');
    } finally {
      setIsSavingGlobal(false);
    }
  };

  const handleSaveDraft = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSavingProfile) return;
    setIsSavingProfile(true);
    try {
      await saveTaxProfile(draft, {
        globalTaxEnabled: taxReceiptEnabled,
        requireMerchantDetails,
      });
      await refreshProfiles();
      onNotify(
        draft.taxExempt
          ? `บันทึกสถานะ "ยกเว้นข้อมูลภาษี" สำหรับ ${draft.scope === 'organizer' ? 'ผู้จัดงานหลัก' : draft.legalName || 'บูธ'} เรียบร้อย`
          : `บันทึกข้อมูลใบเสร็จและภาษีสำหรับ ${draft.legalName || draft.profileId} เรียบร้อยแล้ว`,
        'success',
      );
    } catch (err: any) {
      onNotify(err?.message || 'บันทึกข้อมูลภาษีไม่สำเร็จ (ตรวจสอบสิทธิ์แอดมิน)', 'error');
    } finally {
      setIsSavingProfile(false);
    }
  };

  const previewTaxId = includeIdOnReceipt ? resolveDisplayTaxId(draft, maskPersonalId) : '';
  const sampleGross = 1000;
  const sampleVat =
    draft.vatRegistered && draft.vatRate > 0
      ? Math.round((sampleGross - (sampleGross * 100) / (100 + draft.vatRate) + Number.EPSILON) * 100) / 100
      : 0;

  return (
    <div className="bg-white rounded-3xl p-6 border border-slate-100 shadow-sm space-y-5">
      {/* Header + Global Exempt Toggle */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 pb-4 border-b border-slate-100">
        <div className="flex items-start gap-3">
          <div className="w-11 h-11 rounded-2xl bg-indigo-50 text-indigo-600 flex items-center justify-center shrink-0">
            <Receipt className="w-5 h-5" />
          </div>
          <div>
            <h3 className="font-bold text-slate-800 text-sm flex items-center gap-2 flex-wrap">
              หมวดใบเสร็จ & ข้อมูลภาษีร้านค้า / ผู้จัดงาน
              <span
                className={`text-[10px] font-bold px-2 py-0.5 rounded-md border ${
                  taxReceiptEnabled
                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                    : 'bg-slate-100 text-slate-600 border-slate-200'
                }`}
              >
                {taxReceiptEnabled ? 'เปิดเก็บข้อมูลภาษี' : 'ยกเว้นระบบภาษี (ไม่บังคับกรอก)'}
              </span>
            </h3>
            <p className="text-[11px] text-slate-500 mt-0.5">
              เก็บชื่อบริษัท/ร้านค้า เลขบัตรประชาชนหรือเลขผู้เสียภาษี 13 หลัก และที่อยู่แยกไว้ในคอลเลกชันป้องกันสิทธิ์เฉพาะแอดมิน/สตาฟ (ไม่เปิดสาธารณะ)
            </p>
          </div>
        </div>

        <label className="inline-flex items-center gap-2.5 px-4 py-2.5 rounded-2xl border cursor-pointer transition shrink-0 select-none bg-slate-50 border-slate-200 hover:bg-slate-100">
          <input
            type="checkbox"
            checked={!taxReceiptEnabled}
            disabled={isSavingGlobal}
            onChange={(e) => {
              const exemptMode = e.target.checked;
              const nextEnabled = !exemptMode;
              setTaxReceiptEnabled(nextEnabled);
              handleSaveGlobalToggle({ taxReceiptEnabled: nextEnabled });
            }}
            className="w-4 h-4 rounded accent-primary"
          />
          <span className="text-xs font-bold text-slate-700 flex items-center gap-1.5">
            <Ban className="w-3.5 h-3.5 text-slate-500" />
            ยกเว้นการกรอกรายละเอียดภาษีสำหรับงานนี้
          </span>
        </label>
      </div>

      {!taxReceiptEnabled ? (
        <div className="bg-slate-50 border border-dashed border-slate-200 rounded-2xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="text-xs text-slate-600 space-y-1">
            <p className="font-bold text-slate-800">กิจกรรมนี้ยกเว้นระบบภาษีอยู่ (ไม่ต้องกรอกเลขบัตรประชาชน/ข้อมูลร้านค้า)</p>
            <p className="text-[11px] text-slate-500">
              ใบเสร็จทางอีเมลและ LINE จะส่งเฉพาะยอดเงินและรายละเอียดรายการตามปกติ หากต้องการออกใบเสร็จพร้อมข้อมูลภาษีเมื่อใด สามารถกดเปิดใช้งานได้ทันที
            </p>
          </div>
          <button
            type="button"
            disabled={isSavingGlobal}
            onClick={() => {
              setTaxReceiptEnabled(true);
              handleSaveGlobalToggle({ taxReceiptEnabled: true });
            }}
            className="px-4 py-2.5 rounded-xl bg-primary text-white text-xs font-bold hover:bg-primary-hover shrink-0 cursor-pointer"
          >
            เปิดใช้ระบบข้อมูลภาษี
          </button>
        </div>
      ) : (
        <div className="space-y-5">
          {/* Global Tax Receipt Policy */}
          <div className="bg-indigo-50/50 border border-indigo-100 rounded-2xl p-4 space-y-3">
            <div className="flex flex-wrap gap-4">
              <label className="flex items-center gap-2 text-xs font-bold text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={requireMerchantDetails}
                  onChange={(e) => setRequireMerchantDetails(e.target.checked)}
                  className="w-4 h-4 rounded accent-primary"
                />
                บังคับกรอกชื่อ เลขผู้เสียภาษี และที่อยู่ให้ครบก่อนบันทึก
              </label>
              <label className="flex items-center gap-2 text-xs font-bold text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeIdOnReceipt}
                  onChange={(e) => setIncludeIdOnReceipt(e.target.checked)}
                  className="w-4 h-4 rounded accent-primary"
                />
                แสดงเลขผู้เสียภาษี/บัตรประชาชนบนใบเสร็จลูกค้า
              </label>
              <label className="flex items-center gap-2 text-xs font-bold text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={maskPersonalId}
                  onChange={(e) => setMaskPersonalId(e.target.checked)}
                  className="w-4 h-4 rounded accent-primary"
                />
                ปิดบังเลขบัตรประชาชนบางส่วน (PDPA Masking)
              </label>
            </div>
            <button
              type="button"
              disabled={isSavingGlobal}
              onClick={() => handleSaveGlobalToggle()}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-indigo-600 text-white text-xs font-bold hover:bg-indigo-700 disabled:opacity-60 cursor-pointer"
            >
              {isSavingGlobal ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle2 className="w-3.5 h-3.5" />}
              บันทึกนโยบายใบเสร็จ & ภาษี
            </button>
          </div>

          {/* Profile Selector: Organizer + Booths */}
          <div className="space-y-2">
            <label className="block text-xs font-bold text-slate-600">
              เลือกร้านค้า / ผู้จัดงานที่ต้องการกรอกรายละเอียดใบเสร็จ:
              {isLoadingProfiles && <span className="ml-2 text-slate-400 font-normal">กำลังโหลด...</span>}
            </label>
            <div className="flex flex-wrap gap-2">
              {(() => {
                const orgId = getOrganizerProfileId();
                const orgSaved = profileMap.get(orgId);
                const active = selectedProfileId === orgId;
                return (
                  <button
                    type="button"
                    onClick={() => setSelectedProfileId(orgId)}
                    className={`px-3.5 py-2 rounded-xl text-xs font-bold border transition cursor-pointer inline-flex items-center gap-1.5 ${
                      active
                        ? 'bg-primary text-white border-primary shadow-sm'
                        : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                    }`}
                  >
                    <Building2 className="w-3.5 h-3.5" />
                    ผู้จัดงานหลัก (Top-Up)
                    {orgSaved?.taxExempt ? (
                      <span className="text-[10px] opacity-80">• ยกเว้น</span>
                    ) : orgSaved?.taxId ? (
                      <span className="text-[10px] opacity-80">• ✓</span>
                    ) : null}
                  </button>
                );
              })()}
              {(booths || []).map((b) => {
                const bid = getBoothProfileId(b.id);
                const saved = profileMap.get(bid);
                const active = selectedProfileId === bid;
                return (
                  <button
                    key={b.id}
                    type="button"
                    onClick={() => setSelectedProfileId(bid)}
                    className={`px-3.5 py-2 rounded-xl text-xs font-bold border transition cursor-pointer inline-flex items-center gap-1.5 ${
                      active
                        ? 'bg-primary text-white border-primary shadow-sm'
                        : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                    }`}
                  >
                    🎪 {b.name}
                    {saved?.taxExempt ? (
                      <span className="text-[10px] opacity-80">• ยกเว้น</span>
                    ) : saved?.taxId ? (
                      <span className="text-[10px] opacity-80">• ✓</span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Profile Form + Live Preview */}
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
            <form onSubmit={handleSaveDraft} className="xl:col-span-7 bg-slate-50 border border-slate-200 rounded-2xl p-5 space-y-4">
              {/* Per-Merchant Tax Exempt Switch */}
              <div className="flex items-center justify-between gap-3 flex-wrap pb-3 border-b border-slate-200">
                <div className="flex gap-1.5 bg-white p-1 rounded-xl border border-slate-200">
                  <button
                    type="button"
                    onClick={() => setDraft((d) => ({ ...d, entityType: 'juristic' }))}
                    className={`px-3 py-1.5 rounded-lg text-xs font-bold inline-flex items-center gap-1 cursor-pointer ${
                      draft.entityType === 'juristic'
                        ? 'bg-slate-900 text-white'
                        : 'text-slate-600 hover:bg-slate-100'
                    }`}
                  >
                    <Building2 className="w-3.5 h-3.5" /> นิติบุคคล / บริษัท
                  </button>
                  <button
                    type="button"
                    onClick={() => setDraft((d) => ({ ...d, entityType: 'individual' }))}
                    className={`px-3 py-1.5 rounded-lg text-xs font-bold inline-flex items-center gap-1 cursor-pointer ${
                      draft.entityType === 'individual'
                        ? 'bg-slate-900 text-white'
                        : 'text-slate-600 hover:bg-slate-100'
                    }`}
                  >
                    <User className="w-3.5 h-3.5" /> บุคคลธรรมดา / ร้านค้า
                  </button>
                </div>

                <label className="inline-flex items-center gap-2 text-xs font-bold text-amber-800 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={draft.taxExempt}
                    onChange={(e) => setDraft((d) => ({ ...d, taxExempt: e.target.checked }))}
                    className="w-4 h-4 rounded accent-amber-600"
                  />
                  ยกเว้นภาษีเฉพาะร้านค้านี้
                </label>
              </div>

              <div className={`space-y-3 ${draft.taxExempt ? 'opacity-60' : ''}`}>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className={draft.entityType === 'juristic' ? 'sm:col-span-2' : 'sm:col-span-3'}>
                    <label className="block text-[11px] font-bold text-slate-600 mb-1">
                      ชื่อบริษัท / ร้านค้า / ชื่อ-นามสกุลเจ้าของกิจกรรม {requireMerchantDetails && !draft.taxExempt ? '*' : ''}
                    </label>
                    <input
                      type="text"
                      value={draft.legalName}
                      onChange={(e) => setDraft((d) => ({ ...d, legalName: e.target.value }))}
                      placeholder={
                        draft.entityType === 'juristic'
                          ? 'เช่น บริษัท ตัวอย่าง จำกัด'
                          : 'เช่น นายสมชาย ใจดี (ร้านเครื่องดื่ม)'
                      }
                      className="w-full px-3 py-2.5 bg-white border border-slate-200 rounded-xl text-xs font-medium text-slate-800"
                    />
                  </div>
                  {draft.entityType === 'juristic' && (
                    <div>
                      <label className="block text-[11px] font-bold text-slate-600 mb-1">รหัสสาขา (00000=สนง.ใหญ่)</label>
                      <input
                        type="text"
                        value={draft.branchCode}
                        onChange={(e) => setDraft((d) => ({ ...d, branchCode: e.target.value }))}
                        placeholder="00000"
                        className="w-full px-3 py-2.5 bg-white border border-slate-200 rounded-xl font-mono text-xs text-slate-800"
                      />
                    </div>
                  )}
                </div>

                <div>
                  <label className="block text-[11px] font-bold text-slate-600 mb-1">
                    {draft.entityType === 'juristic'
                      ? 'เลขประจำตัวผู้เสียภาษี 13 หลัก'
                      : 'เลขบัตรประจำตัวประชาชน / เลขผู้เสียภาษี 13 หลัก'}{' '}
                    {requireMerchantDetails && !draft.taxExempt ? '*' : ''}
                  </label>
                  <div className="relative">
                    <input
                      type={showTaxIdPlain ? 'text' : 'password'}
                      inputMode="numeric"
                      maxLength={17}
                      value={draft.taxId}
                      onChange={(e) =>
                        setDraft((d) => ({
                          ...d,
                          taxId: e.target.value.replace(/\D/g, '').slice(0, 13),
                        }))
                      }
                      placeholder="กรอกตัวเลข 13 หลัก"
                      className={`w-full pl-3 pr-10 py-2.5 bg-white border rounded-xl font-mono text-xs text-slate-800 ${
                        draft.taxId && !taxIdValidation.valid ? 'border-red-300' : 'border-slate-200'
                      }`}
                    />
                    <button
                      type="button"
                      onClick={() => setShowTaxIdPlain((v) => !v)}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
                      title={showTaxIdPlain ? 'ซ่อนเลข' : 'แสดงเลข'}
                    >
                      {showTaxIdPlain ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                  {draft.taxId && (
                    <p
                      className={`text-[10px] mt-1 font-semibold flex items-center gap-1 ${
                        taxIdValidation.valid ? 'text-emerald-600' : 'text-red-600'
                      }`}
                    >
                      {taxIdValidation.valid ? (
                        <>
                          <ShieldCheck className="w-3.5 h-3.5" /> เลข 13 หลักถูกต้อง ({formatThaiTaxId(draft.taxId)})
                        </>
                      ) : (
                        <>
                          <AlertCircle className="w-3.5 h-3.5" /> {taxIdValidation.error}
                        </>
                      )}
                    </p>
                  )}
                </div>

                <div>
                  <label className="block text-[11px] font-bold text-slate-600 mb-1">
                    ที่อยู่ออกใบเสร็จ / ใบกำกับภาษี {requireMerchantDetails && !draft.taxExempt ? '*' : ''}
                  </label>
                  <textarea
                    rows={2}
                    value={draft.address}
                    onChange={(e) => setDraft((d) => ({ ...d, address: e.target.value }))}
                    placeholder="เลขที่ ถนน แขวง/ตำบล เขต/อำเภอ จังหวัด รหัสไปรษณีย์"
                    className="w-full px-3 py-2 bg-white border border-slate-200 rounded-xl text-xs text-slate-800"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <label className="flex items-center gap-2 text-xs font-bold text-slate-700 bg-white border border-slate-200 rounded-xl px-3 py-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={draft.vatRegistered}
                      onChange={(e) => setDraft((d) => ({ ...d, vatRegistered: e.target.checked }))}
                      className="w-4 h-4 rounded accent-primary"
                    />
                    จดทะเบียน VAT
                  </label>
                  <div>
                    <label className="block text-[10px] font-bold text-slate-500 mb-0.5">อัตรา VAT (%)</label>
                    <input
                      type="number"
                      min="0"
                      max="100"
                      step="0.5"
                      disabled={!draft.vatRegistered}
                      value={draft.vatRate}
                      onChange={(e) => setDraft((d) => ({ ...d, vatRate: Number(e.target.value) || 0 }))}
                      className="w-full px-3 py-1.5 bg-white border border-slate-200 rounded-xl font-mono text-xs disabled:opacity-50"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-bold text-slate-500 mb-0.5">หัก ณ ที่จ่าย (%)</label>
                    <select
                      value={draft.withholdingTaxRate}
                      onChange={(e) =>
                        setDraft((d) => ({ ...d, withholdingTaxRate: Number(e.target.value) || 0 }))
                      }
                      className="w-full px-3 py-1.5 bg-white border border-slate-200 rounded-xl font-mono text-xs"
                    >
                      <option value={0}>ไม่หัก (0%)</option>
                      <option value={1}>1%</option>
                      <option value={2}>2%</option>
                      <option value={3}>3%</option>
                      <option value={5}>5%</option>
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] font-bold text-slate-600 mb-1">เบอร์โทรศัพท์ฝ่ายบัญชี/ร้านค้า</label>
                    <input
                      type="text"
                      value={draft.phone}
                      onChange={(e) => setDraft((d) => ({ ...d, phone: e.target.value }))}
                      placeholder="02-xxx-xxxx / 08x-xxx-xxxx"
                      className="w-full px-3 py-2 bg-white border border-slate-200 rounded-xl text-xs text-slate-800"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold text-slate-600 mb-1">อีเมลฝ่ายบัญชี/ร้านค้า</label>
                    <input
                      type="email"
                      value={draft.email}
                      onChange={(e) => setDraft((d) => ({ ...d, email: e.target.value }))}
                      placeholder="accounting@example.com"
                      className="w-full px-3 py-2 bg-white border border-slate-200 rounded-xl text-xs text-slate-800"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-[11px] font-bold text-slate-600 mb-1">ข้อความหมายเหตุท้ายใบเสร็จ / ข้อมูลภาษีเพิ่มเติม</label>
                  <input
                    type="text"
                    value={draft.receiptFooterNote}
                    onChange={(e) => setDraft((d) => ({ ...d, receiptFooterNote: e.target.value }))}
                    placeholder="เช่น เอกสารนี้ออกโดยระบบอิเล็กทรอนิกส์ / ได้รับการยกเว้น VAT"
                    className="w-full px-3 py-2 bg-white border border-slate-200 rounded-xl text-xs text-slate-800"
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={isSavingProfile}
                className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-primary text-white text-xs font-bold hover:bg-primary-hover disabled:opacity-60 transition cursor-pointer"
              >
                {isSavingProfile ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
                บันทึกข้อมูลใบเสร็จ & ภาษี
              </button>
            </form>

            {/* Live Receipt Preview */}
            <div className="xl:col-span-5 bg-white border border-slate-200 rounded-2xl p-5 space-y-3 self-start">
              <p className="text-[11px] font-bold text-slate-400 uppercase tracking-wider">ตัวอย่างส่วนหัวใบเสร็จลูกค้า</p>
              {draft.taxExempt ? (
                <div className="rounded-xl bg-amber-50 border border-amber-200 p-4 text-xs text-amber-800">
                  ร้านค้า/โปรไฟล์นี้ตั้งค่า <strong>ยกเว้นข้อมูลภาษี</strong> จึงจะไม่แสดงเลขผู้เสียภาษีหรือยอด VAT บนใบเสร็จ
                </div>
              ) : (
                <div className="rounded-xl border border-slate-200 overflow-hidden text-xs">
                  <div className="px-4 py-3 text-white font-bold" style={{ background: localConfig?.themeColor || '#e11d48' }}>
                    {localConfig?.eventName || 'Event Ticketing'}
                  </div>
                  <div className="p-4 space-y-2 text-slate-700">
                    <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 space-y-1 text-[11px]">
                      <p className="font-bold text-slate-900">
                        {draft.legalName || '(ยังไม่กรอกชื่อบริษัท/ร้านค้า)'}
                        {draft.entityType === 'juristic' && draft.branchCode ? (
                          <span className="font-normal text-slate-500">
                            {' '}({draft.branchCode === '00000' ? 'สำนักงานใหญ่' : `สาขา ${draft.branchCode}`})
                          </span>
                        ) : null}
                      </p>
                      {previewTaxId && (
                        <p className="font-mono text-slate-600">เลขผู้เสียภาษี/บัตร ปชช.: {previewTaxId}</p>
                      )}
                      {draft.address && <p className="text-slate-500">{draft.address}</p>}
                      {(draft.phone || draft.email) && (
                        <p className="text-slate-500">
                          {draft.phone ? `โทร: ${draft.phone}` : ''}
                          {draft.phone && draft.email ? ' • ' : ''}
                          {draft.email ? `อีเมล: ${draft.email}` : ''}
                        </p>
                      )}
                    </div>
                    <div className="bg-slate-50 rounded-lg p-3 text-center">
                      <p className="text-[10px] text-slate-500">ตัวอย่างยอดชำระ</p>
                      <p className="font-mono font-black text-lg text-slate-900">฿1,000.00</p>
                      {draft.vatRegistered && draft.vatRate > 0 && (
                        <p className="font-mono text-[10px] text-slate-500 mt-0.5">
                          ก่อนภาษี ฿{(sampleGross - sampleVat).toFixed(2)} • VAT {draft.vatRate}% ฿{sampleVat.toFixed(2)}
                        </p>
                      )}
                      {draft.withholdingTaxRate > 0 && (
                        <p className="text-[10px] text-amber-700 mt-0.5">
                          หมายเหตุอัตราหัก ณ ที่จ่ายอ้างอิง: {draft.withholdingTaxRate}%
                        </p>
                      )}
                    </div>
                    {draft.receiptFooterNote && (
                      <p className="text-[10px] text-slate-400 pt-1">{draft.receiptFooterNote}</p>
                    )}
                  </div>
                </div>
              )}
              <p className="text-[10px] text-slate-400 leading-relaxed">
                ความปลอดภัยข้อมูล: เลขบัตรประชาชน/เลขผู้เสียภาษีถูกเก็บใน <span className="font-mono">taxProfiles</span> ที่อ่านได้เฉพาะแอดมิน/สตาฟที่ยืนยันตัวตนแล้ว และแก้ไขได้เฉพาะแอดมินเท่านั้น
              </p>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
