/**
 * Masks phone numbers for safe logging while preserving prefix and last 4 digits.
 * Example: "+919876543210" -> "+91******3210"
 */
export const maskPhoneNumber = (phone: string): string => {
  const trimmed = phone.trim();
  if (trimmed.length <= 4) {
    return '*'.repeat(trimmed.length);
  }

  const hasPlus = trimmed.startsWith('+');
  const visiblePrefixLen = hasPlus ? 3 : 2;
  const visibleSuffixLen = 4;

  if (trimmed.length <= visiblePrefixLen + visibleSuffixLen) {
    return `${'*'.repeat(trimmed.length - visibleSuffixLen)}${trimmed.slice(-visibleSuffixLen)}`;
  }

  const prefix = trimmed.slice(0, visiblePrefixLen);
  const suffix = trimmed.slice(-visibleSuffixLen);
  const maskedCount = trimmed.length - visiblePrefixLen - visibleSuffixLen;

  return `${prefix}${'*'.repeat(maskedCount)}${suffix}`;
};
