export const PASSWORD_RULE =
  'Use 8–128 characters, including at least one uppercase letter, one lowercase letter, one digit, and one symbol such as ! or #.';

export function unmetPasswordRules(value: string): string[] {
  const length = Array.from(value).length;
  const missing: string[] = [];
  if (length < 8 || length > 128) missing.push('8–128 characters');
  if (!/[A-Z]/.test(value)) missing.push('an uppercase letter');
  if (!/[a-z]/.test(value)) missing.push('a lowercase letter');
  if (!/[0-9]/.test(value)) missing.push('a digit');
  if (!/[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]/.test(value))
    missing.push('a symbol');
  return missing;
}
