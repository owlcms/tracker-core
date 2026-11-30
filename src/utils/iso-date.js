/**
 * ISO date helpers.
 *
 * OWLCMS sends dates and date-times as ISO strings: "2026-08-26", "2026-08-26T11:00:00",
 * and "2007" for a birth date known only by its year. The V2 parser converts the
 * [year, month, day, hour, minute] arrays of older exports to the same form, so
 * consumers only ever deal with ISO strings.
 */

const ISO_DATE_TIME = /^(\d{4})(?:-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{1,2}))?)?(?!\d)/;

function isoParts(value) {
	if (typeof value !== 'string') {
		return null;
	}
	const match = value.trim().match(ISO_DATE_TIME);
	if (!match) {
		return null;
	}
	const [year, month, day, hour, minute] = match.slice(1).map((part) => (part === undefined ? undefined : Number(part)));
	return { year, month, day, hour, minute };
}

function pad(value) {
	return String(value).padStart(2, '0');
}

/**
 * @param {*} value - ISO date ("2007-01-01", "2007")
 * @returns {string|null} four-digit year, or null
 */
export function isoYear(value) {
	const parts = isoParts(value);
	return parts ? String(parts.year) : null;
}

/**
 * @param {*} value - ISO date; a year-only value maps to January 1st
 * @returns {Date|null} UTC midnight of that date, or null
 */
export function parseIsoDate(value) {
	const parts = isoParts(value);
	if (!parts) {
		return null;
	}
	return new Date(Date.UTC(parts.year, (parts.month ?? 1) - 1, parts.day ?? 1));
}

/**
 * @param {*} value - ISO date or date-time
 * @returns {string} "YYYY-MM-DD", or '' when the value has no full date
 */
export function formatIsoDate(value) {
	const parts = isoParts(value);
	if (!parts || parts.month === undefined) {
		return '';
	}
	return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`;
}

/**
 * @param {*} value - ISO date-time
 * @returns {string} "HH:MM", or '' when the value has no time
 */
export function formatIsoTime(value) {
	const parts = isoParts(value);
	if (!parts || parts.hour === undefined) {
		return '';
	}
	return `${pad(parts.hour)}:${pad(parts.minute)}`;
}

/**
 * Compare ISO dates or date-times chronologically; missing values sort last.
 */
export function compareIsoDateTimes(left, right) {
	const leftParts = isoParts(left);
	const rightParts = isoParts(right);
	if (!leftParts) return rightParts ? 1 : 0;
	if (!rightParts) return -1;
	for (const key of ['year', 'month', 'day', 'hour', 'minute']) {
		const difference = (leftParts[key] ?? 0) - (rightParts[key] ?? 0);
		if (difference !== 0) return difference;
	}
	return 0;
}

/**
 * Convert an array date from an older export to its ISO string; other values are returned unchanged.
 * Only the V2 parser should need this.
 * @param {*} value - [year, month, day] or [year, month, day, hour, minute, ...]
 */
export function legacyDateToIso(value) {
	if (!Array.isArray(value) || value.length < 3) {
		return value;
	}
	const [year, month, day, hour, minute] = value.map(Number);
	if (![year, month, day].every(Number.isFinite)) {
		return value;
	}
	const date = `${year}-${pad(month)}-${pad(day)}`;
	return Number.isFinite(hour) ? `${date}T${pad(hour)}:${pad(minute || 0)}:00` : date;
}
