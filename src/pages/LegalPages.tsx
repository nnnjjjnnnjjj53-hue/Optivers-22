import React, { useEffect } from 'react';
import { useOptiVerse } from '../services/optiverseStore';
import { I } from '../components/Icons';
import { LegalFooterLinks } from '../components/LegalFooterLinks';

const LAST_UPDATED_AR = '29 نوفمبر 2026';

function resolveSupportChannels() {
  const envEmail = (import.meta.env.VITE_ADMIN_EMAIL || '').trim();
  const supportEmail = envEmail || 'support@optiverse.app';
  const rawWa = (import.meta.env.VITE_ADMIN_WA || '201000000000').replace(/\D/g, '') || '201000000000';
  const displayWa = rawWa.startsWith('20') ? `+${rawWa}` : rawWa;
  return { supportEmail, rawWa, displayWa };
}

function LegalPageShell({
  doc,
  title,
  subtitle,
  children,
}: {
  doc: 'privacy' | 'terms';
  title: string;
  subtitle: string;
  children: React.ReactNode;
}) {
  const { navigate } = useOptiVerse();

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const prev = document.title;
    document.title = `${title} | OptiVerse`;
    return () => {
      document.title = prev;
    };
  }, [title]);

  const goTo = (e: React.MouseEvent<HTMLAnchorElement>, path: '/' | '/privacy' | '/terms') => {
    e.preventDefault();
    navigate(path);
    if (typeof window !== 'undefined') {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  return (
    <div dir="rtl" className="min-h-[100dvh] flex flex-col bg-[#F8F9FA] text-[#0F172A]">
      <header className="bg-white/95 backdrop-blur-md border-b border-[#E2E8F0] sticky top-0 z-30">
        <div className="max-w-4xl mx-auto px-4 py-3 flex items-center justify-between gap-3">
          <a
            href="/"
            dir="ltr"
            onClick={(e) => goTo(e, '/')}
            className="inline-flex items-center gap-2 min-h-[44px] font-extrabold text-lg sm:text-xl whitespace-nowrap shrink-0 text-[#0F172A]"
          >
            <span>
              Opti<span className="text-[#0284C7]">Verse</span>
            </span>
            <span className="w-9 h-9 rounded-xl bg-[#0F172A] text-white flex items-center justify-center shrink-0">
              <I n="glasses" s={20} />
            </span>
          </a>

          <div className="flex items-center gap-2">
            <a
              href={doc === 'privacy' ? '/terms' : '/privacy'}
              onClick={(e) => goTo(e, doc === 'privacy' ? '/terms' : '/privacy')}
              className="btn btn-g btn-sm text-xs font-bold whitespace-nowrap"
            >
              {doc === 'privacy' ? 'شروط الاستخدام' : 'سياسة الخصوصية'}
            </a>
            <a
              href="/"
              onClick={(e) => goTo(e, '/')}
              className="btn btn-p btn-sm text-xs font-bold whitespace-nowrap"
            >
              الرئيسية
            </a>
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-4xl w-full mx-auto px-4 sm:px-6 py-7 sm:py-10 space-y-6">
        <div className="bg-white border border-[#E2E8F0] rounded-3xl p-5 sm:p-8 shadow-sm space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="badge b-acc">
              <I n="lock" s={13} /> الوثائق القانونية للمنصة
            </span>
            <span className="text-xs font-bold text-slate-500">
              تاريخ آخر تحديث: {LAST_UPDATED_AR}
            </span>
          </div>
          <h1 className="text-2xl sm:text-3xl font-extrabold text-[#0F172A]">{title}</h1>
          <p className="text-sm text-slate-600 leading-7">{subtitle}</p>
        </div>

        <div className="bg-white border border-[#E2E8F0] rounded-3xl p-5 sm:p-8 shadow-sm space-y-6">
          {children}
        </div>
      </main>

      <footer className="border-t border-[#E2E8F0] bg-white py-5 px-4 text-center text-xs text-slate-500 space-y-2">
        <div>
          © 2026{' '}
          <span dir="ltr" className="inline-block font-bold text-[#0F172A]">
            OptiVerse
          </span>{' '}
          — منصة معاينة النظارات الافتراضية لمحلات البصريات
        </div>
        <div>
          <LegalFooterLinks />
        </div>
      </footer>
    </div>
  );
}

function LegalItem({ num, title, body }: { num: string; title: string; body: React.ReactNode }) {
  return (
    <section className="space-y-1.5 border-b border-slate-100 pb-5 last:border-b-0 last:pb-0">
      <h2 className="font-extrabold text-base sm:text-lg text-[#0F172A] flex items-center gap-2">
        <span className="w-7 h-7 rounded-lg bg-sky-50 border border-sky-200 text-[#0284C7] text-xs font-extrabold inline-flex items-center justify-center shrink-0">
          {num}
        </span>
        <span>{title}</span>
      </h2>
      <p className="text-sm text-slate-600 leading-7 ps-9">{body}</p>
    </section>
  );
}

export function PrivacyPolicyPage() {
  const { supportEmail, rawWa, displayWa } = resolveSupportChannels();

  return (
    <LegalPageShell
      doc="privacy"
      title="سياسة الخصوصية"
      subtitle="توضح هذه السياسة كيفية جمع البيانات وحمايتها واستخدامها على منصة OptiVerse الخاصة بمعاينة النظارات الافتراضية لمحلات البصريات."
    >
      <LegalItem
        num="1"
        title="عن المنصة"
        body={
          <>
            منصة{' '}
            <span dir="ltr" className="inline-block font-bold text-[#0F172A]">
              OptiVerse
            </span>{' '}
            هي منصة معاينة نظارات افتراضية لمحلات البصريات، تمكّن المحلات من عرض منتجاتها وتتيح للعملاء تجربة النظارات والتواصل مع المحل مباشرة.
          </>
        }
      />

      <LegalItem
        num="2"
        title="البيانات التي نجمعها من التاجر"
        body="عند تسجيل التاجر أو إدارة متجره نجمع: الاسم، البريد الإلكتروني، رقم الموبايل/الواتساب، اسم المحل والمحافظة، وصور المنتجات ومواصفاتها."
      />

      <LegalItem
        num="3"
        title="البيانات التي نجمعها من العميل"
        body="نجمع الاسم ورقم الموبايل فقط عند قيام العميل بإرسال طلب أو استفسار للمحل، بالإضافة إلى صورة الروشتة (الكشف الطبي) في حال رفعها العميل بإرادته."
      />

      <LegalItem
        num="4"
        title="كاميرا المعاينة الافتراضية"
        body="تُعالج صورة الكاميرا أو الصورة الشخصية داخل متصفح العميل فقط ولا يتم رفعها أو تخزينها على خوادمنا، ولا تُشارك إلا إذا اختار العميل مشاركتها بنفسه عبر أزرار المشاركة."
      />

      <LegalItem
        num="5"
        title="كيفية استخدام البيانات"
        body="نستخدم البيانات فقط لتشغيل الخدمة، عرض المتاجر والنظارات، وتسهيل التواصل والطلبات بين العميل والمحل، ولا نبيع هذه البيانات أو نشاركها لأغراض تجارية مع أي طرف ثالث."
      />

      <LegalItem
        num="6"
        title="التخزين والتشغيل وتسجيل الدخول"
        body={
          <>
            تعتمد المنصة في التشغيل وقواعد البيانات على خدمات{' '}
            <span dir="ltr" className="inline-block font-bold text-[#0F172A]">
              Supabase
            </span>{' '}
            و{' '}
            <span dir="ltr" className="inline-block font-bold text-[#0F172A]">
              Vercel
            </span>
            ، ويتم تسجيل الدخول لحسابات التجار عبر{' '}
            <span dir="ltr" className="inline-block font-bold text-[#0F172A]">
              Google
            </span>{' '}
            أو البريد الإلكتروني.
          </>
        }
      />

      <LegalItem
        num="7"
        title="حماية صور الروشتة"
        body="تُحفظ صور الروشتة المرفوعة من العميل في تخزين خاص ومؤمّن لا يصل إليه إلا صاحب المحل المعني لمتابعة تجهيز الطلب."
      />

      <LegalItem
        num="8"
        title="حق حذف البيانات والحساب"
        body="يمكن لأي مستخدم (تاجر أو عميل) طلب حذف بياناته أو حسابه بالكامل بالتواصل معنا عبر قنوات الدعم الموضحة أدناه، ويتم تنفيذ الحذف نهائيًا."
      />

      <section className="rounded-2xl bg-[#F8F9FA] border border-[#E2E8F0] p-4 sm:p-5 space-y-2.5">
        <h2 className="font-extrabold text-sm sm:text-base text-[#0F172A]">التواصل مع الدعم</h2>
        <p className="text-xs sm:text-sm text-slate-600 leading-6">
          لأي استفسار بخصوص الخصوصية أو لطلب حذف حسابك أو بياناتك، تواصل معنا مباشرة عبر:
        </p>
        <div className="flex flex-wrap items-center gap-2.5 text-xs sm:text-sm">
          <a
            href={`mailto:${supportEmail}`}
            dir="ltr"
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white border border-[#E2E8F0] hover:border-[#0284C7] font-bold text-[#0F172A] transition"
          >
            <span>✉️</span>
            <span>{supportEmail}</span>
          </a>
          <a
            href={`https://wa.me/${rawWa}?text=${encodeURIComponent('مرحباً دعم OptiVerse، لدي استفسار بخصوص الخصوصية أو حذف البيانات.')}`}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-50 border border-emerald-200 hover:bg-emerald-100 font-bold text-[#059669] transition"
          >
            <I n="msg" s={15} />
            <span>واتساب الدعم: </span>
            <span dir="ltr">{displayWa}</span>
          </a>
        </div>
        <div className="text-[0.72rem] text-slate-500 pt-1">
          تاريخ آخر تحديث: {LAST_UPDATED_AR}
        </div>
      </section>
    </LegalPageShell>
  );
}

export function TermsOfServicePage() {
  const { supportEmail, rawWa, displayWa } = resolveSupportChannels();

  return (
    <LegalPageShell
      doc="terms"
      title="شروط الاستخدام"
      subtitle="تنظم هذه الشروط استخدام منصة OptiVerse للتجار وزوار المتاجر الإلكترونية المرتبطة بالمنصة."
    >
      <LegalItem
        num="1"
        title="الاشتراك والفترة التجريبية"
        body="تعمل الخدمة بنظام اشتراك شهري (أو سنوي) لمحلات البصريات بعد فترة تجربة مجانية مدتها 14 يومًا لتجربة لوحة التحكم والمتجر الإلكتروني."
      />

      <LegalItem
        num="2"
        title="طبيعة المعاينة الافتراضية"
        body="المعاينة الافتراضية للنظارات على الوجه تقريبية واسترشادية لتوضيح الشكل والمقاس العام، ولا تضمن تطابق المقاس الحقيقي للنظارة بشكل كامل، ويُعتمد المقاس النهائي مع أخصائي البصريات في المحل."
      />

      <LegalItem
        num="3"
        title="مسؤولية التاجر"
        body="يتحمل التاجر المسؤولية الكاملة عن صحة ودقة بيانات منتجاته وأسعارها وتوافرها، وكذلك عن التواصل والتعامل المباشر مع عملائه."
      />

      <LegalItem
        num="4"
        title="دور المنصة كوسيط تقني"
        body={
          <>
            تعمل منصة{' '}
            <span dir="ltr" className="inline-block font-bold text-[#0F172A]">
              OptiVerse
            </span>{' '}
            كوسيط تقني لتوفير واجهة العرض والمعاينة وإرسال الطلبات فقط، ولا تتحمل أي مسؤولية عن عمليات البيع أو الدفع أو التسليم أو جودة المنتجات بين المحل والعميل.
          </>
        }
      />

      <LegalItem
        num="5"
        title="إيقاف الحسابات المخالفة"
        body="يحق لإدارة المنصة إيقاف أو تعليق أي حساب يخالف هذه الشروط أو يسيء استخدام الخدمة أو يقدّم بيانات مضللة دون إشعار مسبق في الحالات الجسيمة."
      />

      <LegalItem
        num="6"
        title="المحتوى وحقوق الملكية"
        body="يُمنع رفع أي محتوى مخالف للقانون أو صور أو علامات أو مواد محمية بحقوق ملكية فكرية لا يملكها المستخدم أو لا يملك تصريحًا باستخدامها."
      />

      <LegalItem
        num="7"
        title="تعديل الشروط"
        body="نحتفظ بحق تعديل أو تحديث شروط الاستخدام عند الحاجة مع إشعار المستخدمين بالتعديلات الجوهرية عبر المنصة أو البريد الإلكتروني المسجل."
      />

      <section className="rounded-2xl bg-[#F8F9FA] border border-[#E2E8F0] p-4 sm:p-5 space-y-2.5">
        <h2 className="font-extrabold text-sm sm:text-base text-[#0F172A]">للتواصل والاستفسارات</h2>
        <div className="flex flex-wrap items-center gap-2.5 text-xs sm:text-sm">
          <a
            href={`mailto:${supportEmail}`}
            dir="ltr"
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white border border-[#E2E8F0] hover:border-[#0284C7] font-bold text-[#0F172A] transition"
          >
            <span>✉️</span>
            <span>{supportEmail}</span>
          </a>
          <a
            href={`https://wa.me/${rawWa}?text=${encodeURIComponent('مرحباً دعم OptiVerse، لدي استفسار بخصوص شروط الاستخدام.')}`}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-50 border border-emerald-200 hover:bg-emerald-100 font-bold text-[#059669] transition"
          >
            <I n="msg" s={15} />
            <span>واتساب الدعم: </span>
            <span dir="ltr">{displayWa}</span>
          </a>
        </div>
        <div className="text-[0.72rem] text-slate-500 pt-1">
          تاريخ آخر تحديث: {LAST_UPDATED_AR}
        </div>
      </section>
    </LegalPageShell>
  );
}
