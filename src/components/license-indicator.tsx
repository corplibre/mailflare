"use client";

/**
 * The "Upgrade" pill that used to sit in every layout header and led to the license
 * purchase page. This fork opens every gated feature (see `getLicenseEntitlements`),
 * and customers never see Mailflare's own screens, so nothing is shown. The licenses
 * page and its API stay for the administrator who types the URL; only the nudge is gone.
 */
export function LicenseIndicator() {
	return null;
}
