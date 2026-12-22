export function isIos(): boolean {
  const ua = navigator.userAgent ?? "";
  if (/iPhone|iPad|iPod/.test(ua)) return true;
  // iPadOS reports a desktop Mac UA but has a touch screen.
  return navigator.platform === "MacIntel" && (navigator.maxTouchPoints ?? 0) > 1;
}

/**
 * The installed iOS app opens web links in its own browser sheet, which can be left blank on top of the mail.
 * There, links go to Safari itself through its x-safari-https: scheme (undocumented; needs iOS 17, which is
 * also when URL.canParse arrived, and an installed app's user agent doesn't always give the version).
 */
export function linksOpenInSafari(): boolean {
  return isIos() && (navigator as { standalone?: boolean }).standalone === true && "canParse" in URL;
}
