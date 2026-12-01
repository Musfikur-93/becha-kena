/**
 * Masks an E.164 Bangladeshi phone number retaining operator prefix:
 * e.g. "+8801711223344" -> "+88017XX-XXXXXX" (database.md §6.1 OPT-01).
 */
export function maskPhoneNumber(phone: string): string {
  if (!phone) return '+8801XXX-XXXXXX';
  return `${phone.slice(0, 6)}XX-XXXXXX`;
}

/**
 * Escapes user-provided strings before building MongoDB regex filters to prevent ReDoS.
 */
export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
