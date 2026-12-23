export function monthKeyOf(date: Date): string {
  if (Number.isNaN(date.getTime())) {
    throw new RangeError('Invalid date');
  }
  const year = String(date.getFullYear()).padStart(4, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

export function yearOfMonthKey(monthKey: string): number {
  return Number.parseInt(monthKey.slice(0, 4), 10);
}
