import React, { useState } from 'react';
import { I } from './Icons';
import { useOptiVerse } from '../services/optiverseStore';

interface PendingMerchantGateProps {
  shopName?: string;
}

export function PendingMerchantGate({ shopName }: PendingMerchantGateProps) {
  const { refreshUserSessionAndShop, signOut, navigate, toast } = useOptiVerse();
  const [refreshing, setRefreshing] = useState(false);

  const rawAdminWa = String(import.meta.env.VITE_ADMIN_WA || '').trim();
  const adminWaDigits = rawAdminWa.replace(/\D/g, '');
  const hasAdminPhone = adminWaDigits.length >= 8;
  const telHref = hasAdminPhone
    ? `tel:${rawAdminWa.startsWith('+') ? rawAdminWa.replace(/[^\d+]/g, '') : adminWaDigits}`
    : '';
  const waText = encodeURIComponent(
    shopName
      ? `مرحباً إدارة OptiVerse، تم تسجيل متجر "${shopName}" وهو بانتظار تأكيد التفعيل.`
      : 'مرحباً إدارة OptiVerse، حسابي قيد المراجعة وفي انتظار تأكيد الإدارة.'
  );
  const waHref = hasAdminPhone ? `https://wa.me/${adminWaDigits}?text=${waText}` : '';

  const handleRefreshStatus = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      const updated = await refreshUserSessionAndShop();
      if (updated && (updated.status === 'active' || updated.status === 'trial')) {
        toast('تم تفعيل متجرك! جاري الدخول للوحة التحكم ✓');
        navigate('/merchant');
      } else {
        toast('ما زال حسابك قيد المراجعة من الإدارة');
      }
    } catch {
      toast('تعذّر تحديث الحالة الآن، حاول مرة أخرى');
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div className="min-h-[100dvh] flex items-center justify-center p-4 sm:p-6 bg-[#F8F9FA]" dir="rtl">
      <div className="glass rounded-3xl p-6 sm:p-8 w-full max-w-md text-center space-y-6 border border-amber-300/70 shadow-xl fade">
        <div className="w-16 h-16 mx-auto rounded-2xl bg-amber-50 border border-amber-200 flex items-center justify-center text-3xl">
          ⏳
        </div>

        <div className="space-y-2">
          <h1 className="text-lg sm:text-xl font-extrabold text-[#0F172A] leading-snug">
            حسابك قيد المراجعة وفي انتظار تأكيد الإدارة
          </h1>
          {shopName ? (
            <p className="text-xs sm:text-sm font-bold text-slate-600">
              المتجر المسجل: <span className="text-[#0F172A]">{shopName}</span>
            </p>
          ) : null}
          <p className="text-xs text-slate-500 leading-relaxed">
            سيتم تفعيل حسابك ولوحة التحكم فور مراجعة الإدارة. يمكنك تحديث الحالة أو التواصل معنا عند الحاجة.
          </p>
        </div>

        <div className="space-y-2.5">
          {hasAdminPhone && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <a
                href={waHref}
                target="_blank"
                rel="noreferrer"
                className="btn !bg-[#059669] hover:!bg-[#047857] !text-white w-full py-3 font-extrabold text-sm flex items-center justify-center gap-2"
              >
                <I n="msg" s={16} />
                <span>واتساب</span>
              </a>
              <a
                href={telHref}
                className="btn !bg-[#0284C7] hover:!bg-[#0369A1] !text-white w-full py-3 font-extrabold text-sm flex items-center justify-center gap-2"
              >
                <I n="phone" s={16} />
                <span>اتصال</span>
              </a>
            </div>
          )}

          <button
            type="button"
            disabled={refreshing}
            onClick={handleRefreshStatus}
            className="btn btn-p w-full py-3 font-extrabold text-sm flex items-center justify-center gap-2 disabled:opacity-60 cursor-pointer"
          >
            <I n="refresh" s={15} />
            <span>{refreshing ? 'جاري تحديث الحالة...' : 'تحديث الحالة'}</span>
          </button>

          <button
            type="button"
            onClick={signOut}
            className="btn btn-g w-full py-2.5 font-bold text-xs sm:text-sm text-slate-600 hover:text-rose-700 hover:border-rose-200 cursor-pointer"
          >
            تسجيل الخروج
          </button>
        </div>
      </div>
    </div>
  );
}
