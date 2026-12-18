/**
 * The language of the text the main process draws itself (the tray menu): the interface language the pages report
 * (i18n.js through the preload bridge). Turkish, the main process's default, until a page has reported.
 */
export type DesktopLanguage = 'tr' | 'en';
let current: DesktopLanguage = 'tr';

export const desktopLanguage = (): DesktopLanguage => current;

/** Returns whether the language changed. */
export function setDesktopLanguage(value: DesktopLanguage): boolean {
  if (value === current) return false;
  current = value;
  return true;
}

/** The text of a Turkish and English pair in the current language. */
export const localized = (tr: string, en: string): string => current === 'en' ? en : tr;
