export interface PasswordStrengthResult {
  valid: boolean;
  hasMinLength: boolean;
  hasEnglishLetter: boolean;
  hasDigit: boolean;
  errorMessage: string | null;
}

export const PASSWORD_STRENGTH_ERROR_AR =
  'كلمة المرور لازم تكون 8 أحرف على الأقل وفيها حروف إنجليزية وأرقام';

export function checkPasswordStrength(password: string): PasswordStrengthResult {
  const val = String(password || '');
  const hasMinLength = val.length >= 8;
  const hasEnglishLetter = /[A-Za-z]/.test(val);
  const hasDigit = /[0-9]/.test(val);
  const valid = hasMinLength && hasEnglishLetter && hasDigit;

  return {
    valid,
    hasMinLength,
    hasEnglishLetter,
    hasDigit,
    errorMessage: valid ? null : PASSWORD_STRENGTH_ERROR_AR,
  };
}
