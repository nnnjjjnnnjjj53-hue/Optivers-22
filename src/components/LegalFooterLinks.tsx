import React from 'react';
import { useOptiVerse } from '../services/optiverseStore';

interface LegalFooterLinksProps {
  className?: string;
  linkClassName?: string;
}

export function LegalFooterLinks({ className = '', linkClassName = '' }: LegalFooterLinksProps) {
  const { navigate } = useOptiVerse();

  const goTo = (e: React.MouseEvent<HTMLAnchorElement>, path: '/privacy' | '/terms') => {
    e.preventDefault();
    navigate(path);
    if (typeof window !== 'undefined') {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  const baseLink =
    linkClassName ||
    'inline-flex items-center min-h-[32px] px-1.5 text-slate-600 hover:text-[#0284C7] font-bold hover:underline transition-colors';

  return (
    <span className={`inline-flex flex-wrap items-center justify-center gap-1.5 text-xs ${className}`}>
      <a href="/privacy" onClick={(e) => goTo(e, '/privacy')} className={baseLink}>
        سياسة الخصوصية
      </a>
      <span className="text-slate-300" aria-hidden="true">
        ·
      </span>
      <a href="/terms" onClick={(e) => goTo(e, '/terms')} className={baseLink}>
        شروط الاستخدام
      </a>
    </span>
  );
}

export function MerchantSignupConsentNotice({ className = '' }: { className?: string }) {
  const { navigate } = useOptiVerse();

  const goTo = (e: React.MouseEvent<HTMLAnchorElement>, path: '/privacy' | '/terms') => {
    e.preventDefault();
    navigate(path);
    if (typeof window !== 'undefined') {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  return (
    <p className={`text-[0.72rem] leading-5 text-slate-500 text-center ${className}`}>
      بالتسجيل أنت توافق على{' '}
      <a
        href="/terms"
        onClick={(e) => goTo(e, '/terms')}
        className="text-[#0284C7] font-bold hover:underline"
      >
        الشروط
      </a>{' '}
      و
      <a
        href="/privacy"
        onClick={(e) => goTo(e, '/privacy')}
        className="text-[#0284C7] font-bold hover:underline"
      >
        سياسة الخصوصية
      </a>
    </p>
  );
}
